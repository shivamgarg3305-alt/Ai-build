// Family legacy (docs/FAMILY.md; owner decisions D-F2, D-F4, D-F5): the read-only family views.
//
// Only memories and life records (D-F4) the owner marked shareable with family ('family'), that are live (not
// deleted, erased or a pending candidate), and whose type the member is granted, are ever read. Everything else
// (private records, conversations, imported records, settings, keys, audit) has no path here at all.
//
// D-F2: shared records are decrypted on the server, through the same encrypted reader as the owner's own views, only
// after the family session and its grant were checked on this request.
//
// D-F5: a deterministic history with dates, provenance and visible sources. No AI, no summarising, no generated text,
// and nothing is ever phrased as the owner speaking: each record carries an attribution by evidence kind.
import type { FamilyHistoryResponse, FamilyHistoryItem, FamilyLifeDetail, FamilyLifeRecordInfo, FamilyMemoryInfo, LifeStateInfo } from '@assistant/shared';
import { FAMILY_NOTICE } from '@assistant/shared';
import { readerFor } from '../crypto/encrypted-read';
import type { Database } from '../db/types';
import { AppError } from '../errors';
import { earliest, ENTITY_COLUMNS, latest, statesOf, versionsOf, type EntityRow, type LinkRow } from '../life/graph';
import type { FamilyContext } from './accounts';

type Kind = 'owner_stated' | 'source_documented' | 'observed' | 'ai_interpretation' | 'assumption';
type Confidence = 'low' | 'medium' | 'high' | 'verified';
type Time = { value: string; precision: 'instant' | 'day' | 'month' | 'year' | 'approximate'; end: string | null };

const MEMORY_LIVE = "('active', 'outdated', 'disputed')";
const ENTITY_LIVE = "('active', 'outdated', 'disputed')";

export const notShared = () => AppError.notFound('This record is not shared with you.');

/** Who a statement is from, by evidence kind. Never first person, never the owner's voice for what is not theirs. */
export function attributionOf(kind: Kind): string {
  switch (kind) {
    case 'owner_stated':
      return 'Stated by the owner';
    case 'source_documented':
      return 'From a document the owner recorded';
    case 'observed':
      return 'Noted from a conversation with EVIE';
    case 'ai_interpretation':
      return 'An interpretation by EVIE, not the owner’s words';
    case 'assumption':
      return 'An assumption, not confirmed by the owner';
  }
}

/** The source in words. A document's citation is shown; conversation and owner identifiers never are. */
export function sourceOf(type: 'owner' | 'document' | 'conversation' | null, ref: string | null): { type: 'owner' | 'document' | 'conversation' | 'none'; label: string } {
  if (type === 'owner') return { type, label: 'The owner' };
  if (type === 'document') return { type, label: ref ? `Document: ${ref}` : 'A document (no reference recorded)' };
  if (type === 'conversation') return { type, label: 'A conversation with EVIE (conversations are not shared)' };
  return { type: 'none', label: 'No source recorded' };
}

/** What this member may see on this request: the live shared records of each granted type. */
export interface Visible {
  memories: Set<string>;
  entities: Set<string>;
}

export async function visibleTo(db: Database, f: FamilyContext): Promise<Visible> {
  const memories = f.grants.memories
    ? (await db.all<{ id: string }>(`SELECT id FROM memories WHERE user_id = ? AND sharing = 'family' AND erased_at IS NULL AND status IN ${MEMORY_LIVE}`, [f.ownerId])).map((r) => r.id)
    : [];
  const entities = f.grants.life
    ? (await db.all<{ id: string }>(`SELECT id FROM life_entities WHERE user_id = ? AND sharing = 'family' AND erased_at IS NULL AND status IN ${ENTITY_LIVE}`, [f.ownerId])).map((r) => r.id)
    : [];
  return { memories: new Set(memories), entities: new Set(entities) };
}

function evidenceOf(v: Visible, e: { kind: Kind; confidence: Confidence; sourceType: 'owner' | 'document' | 'conversation' | null; sourceRef: string | null; basis: string[] }) {
  const shared = e.basis.filter((id) => v.memories.has(id) || v.entities.has(id));
  return {
    kind: e.kind,
    attribution: attributionOf(e.kind),
    confidence: e.confidence,
    source: sourceOf(e.sourceType, e.sourceRef),
    basis: { shared, notShared: e.basis.length - shared.length },
  };
}

interface SharedMemoryRow {
  id: string;
  kind: string;
  content: string;
  status: string;
  version: number;
  v_id: string;
  evidence_kind: Kind;
  confidence: Confidence;
  source_type: 'owner' | 'document' | 'conversation' | null;
  source_ref: string | null;
  basis: string;
  event_time: string | null;
  event_precision: Time['precision'] | null;
  recorded_at: string;
}

/** The shared memories (current version), decrypted, in recorded order. */
async function sharedMemories(db: Database, f: FamilyContext, v: Visible, onlyId?: string): Promise<FamilyMemoryInfo[]> {
  if (v.memories.size === 0 || (onlyId && !v.memories.has(onlyId))) return [];
  const raw = await db.all<SharedMemoryRow>(
    `SELECT m.id, m.kind, m.content, m.status, m.version, v.id AS v_id, v.evidence_kind, v.confidence, v.source_type, v.source_ref, v.basis, v.event_time, v.event_precision, v.recorded_at
     FROM memories m JOIN memory_versions v ON v.memory_id = m.id AND v.user_id = m.user_id AND v.version = m.version
     WHERE m.user_id = ? AND m.sharing = 'family' AND m.erased_at IS NULL AND m.status IN ${MEMORY_LIVE}${onlyId ? ' AND m.id = ?' : ''}
     ORDER BY m.created_at, m.rowid`,
    onlyId ? [f.ownerId, onlyId] : [f.ownerId],
  );
  // Each table's fields through its own binding (the memory's content; the version's source), as the owner's views.
  const reader = await readerFor(db, f.ownerId);
  const sources = new Map((await reader.open('memory_versions', raw.map((r) => ({ id: r.v_id, source_ref: r.source_ref })))).map((r) => [r.id, r.source_ref]));
  const opened = await reader.open('memories', raw.map(({ source_ref: _s, ...m }) => m));
  return opened
    .filter((m) => v.memories.has(m.id))
    .map((m) => ({
      id: m.id,
      category: m.kind,
      content: m.content,
      status: m.status,
      eventTime: m.event_time ? { value: m.event_time, precision: m.event_precision ?? 'approximate', end: null } : null,
      recordedAt: m.recorded_at,
      evidence: evidenceOf(v, { kind: m.evidence_kind, confidence: m.confidence, sourceType: m.source_type, sourceRef: sources.get(m.v_id) ?? null, basis: JSON.parse(m.basis) as string[] }),
    }));
}

export async function familyMemories(db: Database, f: FamilyContext): Promise<FamilyMemoryInfo[]> {
  return sharedMemories(db, f, await visibleTo(db, f));
}

const stateVersion = (v: Visible, s: LifeStateInfo) => ({
  version: s.version,
  title: s.title,
  details: s.details as Record<string, unknown>,
  note: s.note,
  change: s.change,
  effectiveTime: s.effectiveTime,
  recordedAt: s.recordedAt,
  evidence: evidenceOf(v, { kind: s.evidence.kind, confidence: s.evidence.confidence, sourceType: s.evidence.source?.type ?? null, sourceRef: s.evidence.source?.ref ?? null, basis: s.evidence.basis }),
});

/** The shared life records with their states (corrections applied; erased versions left out). */
async function sharedEntities(db: Database, f: FamilyContext, v: Visible, onlyId?: string): Promise<{ row: EntityRow; states: LifeStateInfo[] }[]> {
  if (v.entities.size === 0 || (onlyId && !v.entities.has(onlyId))) return [];
  const rows = await (await readerFor(db, f.ownerId)).open('life_entities', await db.all<EntityRow>(
    `SELECT ${ENTITY_COLUMNS} FROM life_entities WHERE user_id = ? AND sharing = 'family' AND erased_at IS NULL AND status IN ${ENTITY_LIVE}${onlyId ? ' AND id = ?' : ''} ORDER BY created_at, rowid`,
    onlyId ? [f.ownerId, onlyId] : [f.ownerId],
  ));
  const out: { row: EntityRow; states: LifeStateInfo[] }[] = [];
  for (const row of rows.filter((r) => v.entities.has(r.id))) {
    out.push({ row, states: statesOf(await versionsOf(db, f.ownerId, row.id)).filter((s) => !s.erased) });
  }
  return out;
}

const recordInfo = (v: Visible, e: { row: EntityRow; states: LifeStateInfo[] }): FamilyLifeRecordInfo => {
  const current = e.states.find((s) => s.current) ?? e.states.at(-1) ?? null;
  return { id: e.row.id, type: e.row.type, status: e.row.status, title: e.row.title, current: current ? stateVersion(v, current) : null };
};

export async function familyLifeRecords(db: Database, f: FamilyContext): Promise<FamilyLifeRecordInfo[]> {
  const v = await visibleTo(db, f);
  return (await sharedEntities(db, f, v)).map((e) => recordInfo(v, e));
}

/** One shared life record with its history and only the links whose other end is also visible to this member. */
export async function familyLifeRecord(db: Database, f: FamilyContext, id: string): Promise<FamilyLifeDetail> {
  const v = await visibleTo(db, f);
  const [entity] = await sharedEntities(db, f, v, id);
  if (!entity) throw notShared();
  const links = await (await readerFor(db, f.ownerId)).open('life_links', await db.all<LinkRow>(
    `SELECT id, from_kind, from_id, to_kind, to_id, relation, status, evidence_kind, confidence, source_type, source_ref, note, basis, supersedes, created_at, updated_at
     FROM life_links WHERE user_id = ? AND status IN ('active', 'outdated', 'disputed') AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?)) ORDER BY created_at, rowid`,
    [f.ownerId, id, id],
  ));
  const visible = (kind: 'entity' | 'memory', other: string) => (kind === 'entity' ? v.entities.has(other) : v.memories.has(other));
  const out: FamilyLifeDetail['links'] = [];
  for (const l of links) {
    const fromHere = l.from_kind === 'entity' && l.from_id === id;
    const kind = fromHere ? l.to_kind : l.from_kind;
    const other = fromHere ? l.to_id : l.from_id;
    if (!visible(kind, other) || other === id) continue;
    const title =
      kind === 'entity'
        ? ((await sharedEntities(db, f, v, other))[0]?.row.title ?? null)
        : ((await sharedMemories(db, f, v, other))[0]?.content ?? null);
    if (title === null) continue;
    out.push({
      relation: l.relation,
      direction: fromHere ? 'to' : 'from',
      other: { kind, id: other, title },
      evidence: evidenceOf(v, { kind: l.evidence_kind, confidence: l.confidence, sourceType: l.source_type, sourceRef: l.source_ref, basis: JSON.parse(l.basis) as string[] }),
    });
  }
  return { ...recordInfo(v, entity), versions: entity.states.map((s) => stateVersion(v, s)), links: out };
}

/**
 * D-F5: the family history. Every dated shared memory and every dated state of a shared life record, in time order
 * (earliest possible instant first, exact before approximate; approximate dates are marked). Records with no recorded date are listed
 * separately, never placed on a guessed date.
 */
export async function familyHistory(db: Database, f: FamilyContext): Promise<FamilyHistoryResponse> {
  const v = await visibleTo(db, f);
  const items: FamilyHistoryItem[] = [];
  const undated: FamilyHistoryResponse['undated'] = [];
  for (const m of await sharedMemories(db, f, v)) {
    const start = m.eventTime ? earliest(m.eventTime.value, m.eventTime.precision) : null;
    if (!m.eventTime || !start || !latest(m.eventTime.value, m.eventTime.precision)) {
      undated.push({ kind: 'memory', id: m.id, title: m.content, recordedAt: m.recordedAt });
      continue;
    }
    items.push({ key: `memory:${m.id}`, kind: 'memory', id: m.id, type: m.category, title: m.content, time: m.eventTime, approximate: m.eventTime.precision === 'approximate', sortKey: start, recordedAt: m.recordedAt, evidence: m.evidence });
  }
  for (const e of await sharedEntities(db, f, v)) {
    let placed = 0;
    for (const s of e.states) {
      const t = s.effectiveTime;
      const start = t ? earliest(t.value, t.precision) : null;
      if (!t || !start || !latest(t.value, t.precision, t.end)) continue;
      placed++;
      const sv = stateVersion(v, s);
      items.push({ key: `life:${e.row.id}:${s.version}`, kind: 'life', id: e.row.id, type: e.row.type, title: s.title, time: t, approximate: t.precision === 'approximate', sortKey: start, recordedAt: s.recordedAt, evidence: sv.evidence });
    }
    if (placed === 0) undated.push({ kind: 'life', id: e.row.id, title: e.row.title, recordedAt: e.row.created_at });
  }
  // Earliest first; on the same earliest instant an exact date before an approximate one, then by recording order.
  items.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || Number(a.approximate) - Number(b.approximate) || a.recordedAt.localeCompare(b.recordedAt) || a.key.localeCompare(b.key));
  return { notice: FAMILY_NOTICE, items, undated };
}
