// Life understanding (F6): a chronological, source-grounded personal knowledge graph built on the F5 memory vault.
// Single owner; every function takes the owner id from the server-side session and scopes every statement by it.
// Migration 0015's triggers are the second layer (owner only, same-owner link ends, append-only versions, tombstones).
//
//   entities     people, places, events, experiences, projects, goals, milestones, decisions, preferences, beliefs.
//                Stable id; the row holds the current title (for search) and status; history lives in versions.
//   versions     APPEND-ONLY snapshots. `created` and the life changes (`evolved`, `progress`, `state`, `outcome`)
//                each start a STATE: what was true from its effective time. A `corrected` version fixes the record
//                of the latest state without pretending the world changed. Nothing is silently replaced: "what was
//                true then", "what is believed now" and "what changed" are all answered from the versions.
//   time         EFFECTIVE time (when it happened or became true, with precision, or unknown) is separate from
//                RECORD time. Unknown stays unknown; approximate stays approximate. The system never fills a date in.
//   evidence     every version and link carries the F3 classification and provenance, validated by claimSchema.
//                Progress and completion need owner or source evidence and a note: never invented or inferred.
//   links        relationships between entities and F5 memories, each with evidence. A correction is a new link that
//                supersedes the old one (kept as history). Contradictions (two places for one event, both orders of
//                two events, dates that disagree with an order) are shown, never resolved silently.
//   creation     ONLY by the owner through the API. Nothing in a conversation, document or model reply creates an
//                entity or a link: untrusted content can never become an authorised fact or relationship.
//   audit        every change is written in one batch with its F2.5 audit-chain entry; never any text in the audit.
import type {
  Sharing,
  LifeChange,
  LifeDetails,
  LifeEntityDetail,
  LifeEntityInfo,
  LifeEntityType,
  LifeExport,
  LifeLinkInfo,
  LifeLinkStatus,
  LifeRelation,
  LifeStateInfo,
  LifeStatus,
  LifeTime,
  LifeVersionInfo,
  TimelineItem,
  TimelineResponse,
} from '@assistant/shared';
import { attribution, claimSchema, type Confidence, type KnowledgeKind } from '../assistant/evidence';
import { withAuditChain } from '../auth/audit';
import { sealerFor, type Sealer } from '../crypto/dual-write';
import { journaledDeletion } from '../journal/deletion-journal';
import { asciiLower, likeContains, readerFor, scan } from '../crypto/encrypted-read';
import { lifeSearchText } from '../crypto/search-text';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import { AppError } from '../errors';
import { normalise, type VaultContext } from '../memory/vault';

export type LifeContext = VaultContext;
type Reader = Pick<VaultContext, 'db' | 'userId'>;

export interface LifeEvidence {
  kind: KnowledgeKind;
  confidence: Confidence;
  source: { type: 'owner' | 'document' | 'conversation'; ref: string } | null;
  basis?: string[];
}

export interface EntityRow {
  id: string;
  type: LifeEntityType;
  title: string;
  status: LifeStatus;
  version: number;
  excluded: number;
  sharing: Sharing;
  created_at: string;
  updated_at: string;
  erased_at: string | null;
}

export interface VersionRow {
  id: string;
  entity_id: string;
  version: number;
  title: string;
  details: string;
  note: string | null;
  evidence_kind: KnowledgeKind;
  confidence: Confidence;
  source_type: 'owner' | 'document' | 'conversation' | null;
  source_ref: string | null;
  basis: string;
  effective_time: string | null;
  effective_precision: LifeTime['precision'] | null;
  end_time: string | null;
  recorded_at: string;
  change: LifeChange;
  created_at: string;
  erased_at: string | null;
}

export interface LinkRow {
  id: string;
  from_kind: 'entity' | 'memory';
  from_id: string;
  to_kind: 'entity' | 'memory';
  to_id: string;
  relation: LifeRelation;
  status: LifeLinkStatus;
  evidence_kind: KnowledgeKind;
  confidence: Confidence;
  source_type: 'owner' | 'document' | 'conversation' | null;
  source_ref: string | null;
  note: string | null;
  basis: string;
  supersedes: string | null;
  created_at: string;
  updated_at: string;
}

export const ENTITY_COLUMNS = 'id, type, title, status, version, excluded, sharing, created_at, updated_at, erased_at';
export const VERSION_COLUMNS =
  'id, entity_id, version, title, details, note, evidence_kind, confidence, source_type, source_ref, basis, effective_time, effective_precision, end_time, recorded_at, change, created_at, erased_at';
export const LINK_COLUMNS =
  'id, from_kind, from_id, to_kind, to_id, relation, status, evidence_kind, confidence, source_type, source_ref, note, basis, supersedes, created_at, updated_at';

const LIVE: readonly LifeStatus[] = ['active', 'outdated', 'disputed'];
const LIVE_LINK: readonly LifeLinkStatus[] = ['active', 'outdated', 'disputed'];
/** Evidence that can establish progress or completion: never an interpretation or an assumption. */
const FIRM: readonly KnowledgeKind[] = ['owner_stated', 'source_documented', 'observed'];

/** Which detail fields apply to which type. Anything else is refused. */
const FIELDS: Readonly<Record<LifeEntityType, readonly (keyof LifeDetails)[]>> = {
  person: ['description'],
  place: ['description'],
  event: ['description'],
  experience: ['description'],
  project: ['description', 'progress', 'targetDate'],
  goal: ['description', 'horizon', 'goalState', 'targetDate', 'progress'],
  milestone: ['description', 'milestoneState', 'targetDate'],
  decision: ['description', 'context', 'options', 'chosen', 'reasoning', 'expectedOutcome', 'actualOutcome', 'lessons', 'decisionState'],
  preference: ['description'],
  belief: ['description'],
};

/** Which life changes apply to which type (a correction applies to every type). */
const CHANGES: Readonly<Record<Exclude<LifeChange, 'created' | 'corrected'>, readonly LifeEntityType[]>> = {
  evolved: ['person', 'place', 'project', 'goal', 'milestone', 'preference', 'belief', 'experience'],
  progress: ['goal', 'project'],
  state: ['goal', 'milestone', 'decision'],
  outcome: ['decision'],
};

const STATE_FIELDS: readonly (keyof LifeDetails)[] = ['goalState', 'milestoneState', 'decisionState'];

/** Allowed relations and their ends. `any` means any entity type; `memory` an F5 memory. */
const RELATION_RULES: Readonly<Record<LifeRelation, { from: readonly string[]; to: readonly string[] }>> = {
  participated_in: { from: ['person'], to: ['event', 'experience', 'project', 'decision'] },
  happened_at: { from: ['event', 'experience', 'decision', 'milestone'], to: ['place'] },
  part_of: { from: ['milestone', 'event', 'experience', 'project', 'goal'], to: ['goal', 'project', 'event', 'experience'] },
  documents: { from: ['memory'], to: ['any'] },
  influenced: { from: ['any', 'memory'], to: ['any'] },
  changed: { from: ['event', 'experience', 'decision', 'person', 'memory'], to: ['preference', 'belief', 'goal', 'decision', 'project'] },
  relates_to: { from: ['any', 'memory'], to: ['any', 'memory'] },
  before: { from: ['event', 'experience', 'decision', 'milestone', 'project'], to: ['event', 'experience', 'decision', 'milestone', 'project'] },
};

export const RELATION_LABEL: Readonly<Record<LifeRelation, string>> = {
  participated_in: 'participated in',
  happened_at: 'happened at',
  influenced: 'influenced',
  relates_to: 'relates to',
  changed: 'changed',
  documents: 'documents',
  part_of: 'is part of',
  before: 'happened before',
};

const notFound = () => AppError.notFound('Life record not found.');
const linkNotFound = () => AppError.notFound('Relationship not found.');
const conflictError = () => new AppError(409, 'life_conflict', 'This record was changed by another request. Reload and try again.');
const invalid = (path: string, message: string) => AppError.validation([{ path, message }]);

// ---- time ---------------------------------------------------------------------------------------------------------

const pad = (v: string) => (v.length === 4 ? `${v}-01-01` : v.length === 7 ? `${v}-01` : v);
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The earliest instant a recorded time can mean (the sort key). Null when it cannot be read as a date. */
export function earliest(value: string, precision: string): string | null {
  if (precision === 'instant') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (!/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) return null;
  const t = Date.parse(`${pad(value)}T00:00:00.000Z`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** The latest instant a recorded time can mean (for range filters: a year overlaps every month of that year). */
export function latest(value: string, precision: string, end?: string | null): string | null {
  const v = end ?? value;
  if (precision === 'instant' && !end) return earliest(v, precision);
  if (/^\d{4}$/.test(v)) return `${v}-12-31T23:59:59.999Z`;
  if (/^\d{4}-\d{2}$/.test(v)) return `${v}-${String(lastDay(Number(v.slice(0, 4)), Number(v.slice(5, 7)))).padStart(2, '0')}T23:59:59.999Z`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T23:59:59.999Z`;
  return earliest(v, 'instant');
}

/** A date-only upper bound includes the whole day. */
const endOfDay = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value);

// ---- evidence -----------------------------------------------------------------------------------------------------

/** The owner's request evidence as recorded evidence. owner_stated (the default) is sourced to the owner. */
export function evidenceFromRequest(e: { kind: KnowledgeKind; confidence: Confidence; sourceRef?: string | undefined; basis?: string[] | undefined } | undefined, ownerRef: string): LifeEvidence {
  const ev = e ?? { kind: 'owner_stated' as const, confidence: 'high' as const };
  return {
    kind: ev.kind,
    confidence: ev.confidence,
    source:
      ev.kind === 'owner_stated' ? { type: 'owner', ref: ownerRef }
      : ev.kind === 'source_documented' ? { type: 'document', ref: ev.sourceRef ?? '' }
      : ev.kind === 'observed' ? { type: 'conversation', ref: ev.sourceRef ?? '' }
      : null,
    basis: ev.basis ?? [],
  };
}

/** Validates evidence through the F3 claim validator: an interpretation is at most medium and names its basis, etc. */
function validateEvidence(value: string, evidence: LifeEvidence, time: LifeTime | null, recordedAt: string): void {
  const parsed = claimSchema.safeParse({
    id: 'candidate',
    subject: 'life record',
    attribute: 'value',
    value: value.slice(0, 4000),
    kind: evidence.kind,
    source: evidence.source,
    basis: evidence.basis ?? [],
    eventTime: time ? { value: time.value, precision: time.precision } : null,
    recordedAt,
    confidence: evidence.confidence,
    supersedes: null,
  });
  if (!parsed.success) throw AppError.validation(parsed.error.issues.map((i) => ({ path: 'evidence', message: i.message })));
}

/** An interpretation can only rest on the owner's existing memories or life records. */
async function assertBasis(db: Database, userId: string, basis: string[] | undefined): Promise<void> {
  for (const id of basis ?? []) {
    const memory = await db.first("SELECT id FROM memories WHERE id = ? AND user_id = ? AND status IN ('active', 'outdated', 'disputed')", [id, userId]);
    const entity = memory ? null : await db.first("SELECT id FROM life_entities WHERE id = ? AND user_id = ? AND status <> 'deleted'", [id, userId]);
    if (!memory && !entity) throw invalid('evidence.basis', 'An interpretation can only be based on existing memories or life records.');
  }
}

/** The F3 attribution line for a version or a link. */
export function evidenceLabel(e: { evidence_kind: KnowledgeKind; confidence: Confidence; source_type: string | null; source_ref: string | null; basis?: string | undefined }, time: { value: string; precision: string } | null, recordedAt: string): string {
  const parsed = claimSchema.safeParse({
    id: 'label',
    subject: 'life record',
    attribute: 'value',
    value: '',
    kind: e.evidence_kind,
    source: e.source_type ? { type: e.source_type, ref: e.source_ref || 'erased' } : null,
    basis: e.basis ? (JSON.parse(e.basis) as string[]) : [],
    eventTime: time,
    recordedAt,
    confidence: e.confidence,
    supersedes: null,
  });
  return parsed.success ? attribution(parsed.data) : `${e.evidence_kind}; confidence: ${e.confidence}`;
}

// ---- audit --------------------------------------------------------------------------------------------------------

/** One audited, atomic change: `statements` then the audit entry, conditional on the claim the statements wrote. */
async function audited(ctx: LifeContext, table: 'life_entities' | 'life_links', id: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<void> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: table === 'life_entities' ? 'life_entity' : 'life_link', entityId: id, metadata },
      ctx.now,
      { condition: { sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND last_claim = ?)`, params: [id, claim] } },
    );
    return { statements: [...build(claim), audit.statement], result: audit.id };
  }).catch((error: unknown) => {
    if (/invalid_life|append_only|life_tombstone|owner_required/.test(error instanceof Error ? error.message : String(error))) throw conflictError();
    throw error;
  });
  if ((await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) === null) throw conflictError();
}

// ---- entities -----------------------------------------------------------------------------------------------------

// F10.8: every read of an encrypted field goes through the reader (the copies while encrypted reads are on).
async function loadEntity(db: Database, userId: string, id: string): Promise<EntityRow> {
  const row = await (await readerFor(db, userId)).openOne('life_entities', await db.first<EntityRow>(`SELECT ${ENTITY_COLUMNS} FROM life_entities WHERE id = ? AND user_id = ?`, [id, userId]));
  if (!row) throw notFound();
  return row;
}

export async function versionsOf(db: Database, userId: string, id: string): Promise<VersionRow[]> {
  return (await readerFor(db, userId)).open('life_entity_versions', await db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? ORDER BY version`, [id, userId]));
}

const openLinks = async (db: Database, userId: string, rows: LinkRow[]) => (await readerFor(db, userId)).open('life_links', rows);

export const parseDetails = (raw: string): LifeDetails => {
  try {
    return JSON.parse(raw) as LifeDetails;
  } catch {
    return {};
  }
};

/** Refuses detail fields that do not apply to the type; drops undefined; keeps nulls (a cleared target date). */
function checkDetails(type: LifeEntityType, details: LifeDetails): LifeDetails {
  const allowed = FIELDS[type];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined) continue;
    if (!allowed.includes(k as keyof LifeDetails)) throw invalid(`details.${k}`, `"${k}" does not apply to a ${type}.`);
    out[k] = v;
  }
  return out as LifeDetails;
}

/** Defaults that are facts about the record, not guesses: a new goal is active, a milestone pending, a decision made. */
function withDefaults(type: LifeEntityType, d: LifeDetails): LifeDetails {
  if (type === 'goal') return { goalState: 'active', ...d };
  if (type === 'milestone') return { milestoneState: 'pending', ...d };
  if (type === 'decision') return { decisionState: 'decided', ...d };
  return d;
}

/**
 * Principle 16: a daily goal names its day and a monthly goal its month (targetDate); a lifelong goal has no target
 * date. short / medium / long keep their existing, optional target date.
 */
function checkGoalPeriod(d: LifeDetails): void {
  const t = d.targetDate ?? null;
  const realDay = (v: string) => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if (d.horizon === 'daily' && !(t && realDay(t))) throw invalid('details.targetDate', 'A daily goal needs its day as the target date (YYYY-MM-DD).');
  if (d.horizon === 'monthly' && !(t && /^\d{4}-(0[1-9]|1[0-2])$/.test(t))) throw invalid('details.targetDate', 'A monthly goal needs its month as the target date (YYYY-MM).');
  if (d.horizon === 'lifelong' && t) throw invalid('details.targetDate', 'A lifelong goal has no target date.');
}

const searchTextOf = lifeSearchText; // (crypto/search-text since F10.8, unchanged)

/**
 * The integrity rules for a new snapshot: no invented progress, no completion without evidence, the state fields only
 * through a state change, outcomes only on decisions.
 */
function checkTransition(type: LifeEntityType, change: LifeChange, before: LifeDetails | null, after: LifeDetails, note: string | null, evidence: LifeEvidence): void {
  if (change !== 'created' && change !== 'corrected' && !CHANGES[change].includes(type)) throw invalid('change', `A ${type} cannot record "${change}".`);
  if (!before && type === 'goal' && !after.horizon) throw invalid('details.horizon', 'A goal needs a horizon: daily, monthly, lifelong, short, medium or long.');
  if (type === 'goal') checkGoalPeriod(after);
  const progressChanged = (after.progress ?? null) !== (before?.progress ?? null) && after.progress !== undefined && after.progress !== null;
  if (progressChanged && !FIRM.includes(evidence.kind)) throw invalid('details.progress', 'Progress can only be recorded from the owner or a source, never inferred.');
  if (progressChanged && !note) throw invalid('note', 'Say what the progress is based on.');
  const completed =
    (after.goalState === 'completed' && before?.goalState !== 'completed') || (after.milestoneState === 'reached' && before?.milestoneState !== 'reached');
  if (completed && (!FIRM.includes(evidence.kind) || !note)) throw invalid('note', 'Completion needs evidence: a note from the owner or a source saying what was achieved.');
  if (after.decisionState === 'reversed' && before?.decisionState !== 'reversed' && !note) throw invalid('note', 'Say why the decision was reversed.');
  const stateChanged = STATE_FIELDS.some((f) => before && after[f] !== before[f]);
  if (before && stateChanged && change !== 'state' && change !== 'corrected') throw invalid('change', 'A change of state is recorded as a "state" change.');
  if (change === 'state' && !stateChanged) throw invalid('details', 'A state change must change the state.');
  if (change === 'progress' && !note) throw invalid('note', 'Describe the progress.');
  if (change === 'outcome') {
    const keys: (keyof LifeDetails)[] = ['context', 'options', 'chosen', 'reasoning', 'expectedOutcome', 'description'];
    if (before && keys.some((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]))) throw invalid('details', 'An outcome records what happened and the lessons; change the decision itself with a correction.');
    if (!after.actualOutcome && !after.lessons) throw invalid('details.actualOutcome', 'Record the actual outcome or a lesson.');
  }
}

/** F10.6: a new version row's id and the encrypted copies of its title, details, note and source (bound to it). */
interface SealedVersion {
  id: string;
  ct: Record<string, string | null>;
  /** F10.12 Stage C preparation: what the plaintext columns store (nothing after commitment). */
  stored: Sealer['stored'];
}
async function sealVersion(sealer: Sealer, version: number, title: string, details: LifeDetails, note: string | null, evidence: LifeEvidence): Promise<SealedVersion> {
  const id = crypto.randomUUID();
  return { id, stored: sealer.stored, ct: await sealer.sealRow('life_entity_versions', { rowId: id, recordVersion: version }, { title, details: JSON.stringify(details), note, source_ref: evidence.source?.ref ?? null }) };
}

function versionInsert(ctx: LifeContext, sealed: SealedVersion, entityId: string, version: number, title: string, details: LifeDetails, note: string | null, evidence: LifeEvidence, time: LifeTime | null, change: LifeChange, claim?: string): SqlStatement {
  const ts = ctx.now.toISOString();
  return {
    sql: `INSERT INTO life_entity_versions (id, entity_id, user_id, version, title, details, note, evidence_kind, confidence, source_type, source_ref, basis, effective_time, effective_precision, end_time, recorded_at, change, created_at, title_ct, details_ct, note_ct, source_ref_ct)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ${claim ? 'EXISTS (SELECT 1 FROM life_entities WHERE id = ? AND last_claim = ?)' : '1'}`,
    params: [
      sealed.id, entityId, ctx.userId, version, sealed.stored(title), sealed.stored(JSON.stringify(details)), sealed.stored(note), evidence.kind, evidence.confidence,
      evidence.source?.type ?? null, sealed.stored(evidence.source?.ref ?? null), JSON.stringify(evidence.basis ?? []),
      time?.value ?? null, time?.precision ?? null, time?.end ?? null, ts, change, ts,
      sealed.ct['title_ct'] ?? null, sealed.ct['details_ct'] ?? null, sealed.ct['note_ct'] ?? null, sealed.ct['source_ref_ct'] ?? null,
      ...(claim ? [entityId, claim] : []),
    ] as SqlValue[],
  };
}

export interface CreateEntityInput {
  type: LifeEntityType;
  title: string;
  details?: LifeDetails | undefined;
  note?: string | null | undefined;
  effectiveTime?: LifeTime | null | undefined;
  evidence: LifeEvidence;
}

/**
 * Live entities of this type whose title equals this one ignoring ASCII case (`lower(title) = ?`). F10.8: while
 * encrypted reads are on, decrypt-and-match over the same candidates (section 7: life titles have no keyed hash).
 */
async function possibleDuplicates(ctx: LifeContext, type: string, title: string): Promise<{ id: string }[]> {
  const reader = await readerFor(ctx.db, ctx.userId);
  if (!reader.encrypted) {
    return ctx.db.all<{ id: string }>("SELECT id FROM life_entities WHERE user_id = ? AND type = ? AND lower(title) = ? AND status <> 'deleted'", [ctx.userId, type, title.toLowerCase()]);
  }
  const wanted = title.toLowerCase();
  const found = await scan(
    (offset, n) => ctx.db.all<{ id: string; title: string }>("SELECT id, title FROM life_entities WHERE user_id = ? AND type = ? AND status <> 'deleted' ORDER BY rowid LIMIT ? OFFSET ?", [ctx.userId, type, n, offset]),
    async (batch) => (await reader.open('life_entities', batch)).filter((e) => asciiLower(e.title) === wanted),
    Number.MAX_SAFE_INTEGER,
  );
  return found.rows.map((e) => ({ id: e.id }));
}

/** Records a new life entity (owner only). Possible duplicates (same type and title) are flagged, not refused. */
export async function createEntity(ctx: LifeContext, input: CreateEntityInput): Promise<{ entity: LifeEntityDetail; possibleDuplicates: string[] }> {
  const title = input.title.trim();
  if (!title || title.length > 300) throw invalid('title', '1 to 300 characters.');
  const details = withDefaults(input.type, checkDetails(input.type, input.details ?? {}));
  const note = input.note?.trim() || null;
  const ts = ctx.now.toISOString();
  validateEvidence(title, input.evidence, input.effectiveTime ?? null, ts);
  await assertBasis(ctx.db, ctx.userId, input.evidence.basis);
  checkTransition(input.type, 'created', null, details, note, input.evidence);
  const duplicates = await possibleDuplicates(ctx, input.type, title);
  const id = crypto.randomUUID();
  // F10.6 dual-write: the entity's title (version 1) and version 1's fields.
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const titleCt = await sealer.seal('life_entities', 'title', { rowId: id, recordVersion: 1 }, title);
  const v1 = await sealVersion(sealer, 1, title, details, note, input.evidence);
  await audited(ctx, 'life_entities', id, 'life.entity_created', { type: input.type, evidenceKind: input.evidence.kind, dated: Boolean(input.effectiveTime) }, (claim) => [
    {
      sql: `INSERT INTO life_entities (id, user_id, type, title, search_text, status, version, excluded, last_claim, created_at, updated_at, title_ct) VALUES (?, ?, ?, ?, ?, 'active', 1, 0, ?, ?, ?, ?)`,
      params: [id, ctx.userId, input.type, sealer.stored(title), sealer.stored(searchTextOf(title, details)), claim, ts, ts, titleCt],
    },
    versionInsert(ctx, v1, id, 1, title, details, note, input.evidence, input.effectiveTime ?? null, 'created'),
  ]);
  return { entity: await getEntity(ctx, id), possibleDuplicates: duplicates.map((d) => d.id) };
}

export interface VersionInput {
  change: Exclude<LifeChange, 'created'>;
  title?: string | undefined;
  details?: LifeDetails | undefined;
  note?: string | null | undefined;
  /** undefined: unknown for a life change; for a correction, keep the corrected state's time. null: unknown. */
  effectiveTime?: LifeTime | null | undefined;
  evidence: LifeEvidence;
  /** F7: the version the owner was looking at. A record that has moved on since is refused (409 stale_version). */
  expectedVersion?: number | undefined;
}

/** A new version: a correction of the record, or a change that happened in life. Earlier versions are kept. */
export async function addVersion(ctx: LifeContext, id: string, input: VersionInput): Promise<LifeEntityDetail> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'life_final', 'This record was deleted and can no longer change.');
  // F7: never overwrite a newer change made on another device. The UPDATE is also conditional on row.version.
  if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
    throw new AppError(409, 'stale_version', 'This record was changed on another device since you opened it. Your change was not saved. Review the current version and try again.');
  }
  const versions = await versionsOf(ctx.db, ctx.userId, id);
  const current = versions.find((v) => v.version === row.version);
  if (!current) throw conflictError();
  const before = parseDetails(current.details);
  const title = input.title?.trim() || current.title;
  const details = checkDetails(row.type, { ...before, ...(input.details ?? {}) });
  const note = input.note?.trim() || null;
  const keepTime = input.change === 'corrected' && input.effectiveTime === undefined;
  const time: LifeTime | null = keepTime
    ? current.effective_time ? { value: current.effective_time, precision: current.effective_precision ?? 'approximate', end: current.end_time } : null
    : input.effectiveTime ?? null;
  const ts = ctx.now.toISOString();
  validateEvidence(title, input.evidence, time, ts);
  await assertBasis(ctx.db, ctx.userId, input.evidence.basis);
  checkTransition(row.type, input.change, before, details, note, input.evidence);
  const sameTime = (a: LifeTime | null, b: ReturnType<typeof timeOf>) => JSON.stringify([a?.value, a?.precision, a?.end ?? null]) === JSON.stringify([b?.value, b?.precision, b?.end ?? null]);
  if (input.change === 'corrected' && !note && title === current.title && JSON.stringify(details) === JSON.stringify(before) && sameTime(time, timeOf(current))) {
    throw invalid('change', 'A correction must change something.');
  }
  const next = row.version + 1;
  // F10.6 dual-write: the entity's title is sealed again under the new version (always written with it).
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const titleCt = await sealer.seal('life_entities', 'title', { rowId: id, recordVersion: next }, title);
  const vNext = await sealVersion(sealer, next, title, details, note, input.evidence);
  // The entity row moves first; the version is written only if this batch moved it (a concurrent change makes the whole
  // batch a no-op instead of leaving a version the entity does not point to).
  await audited(ctx, 'life_entities', id, 'life.entity_versioned', { type: row.type, change: input.change, version: next, evidenceKind: input.evidence.kind, noteGiven: Boolean(note) }, (claim) => [
    {
      sql: 'UPDATE life_entities SET title = ?, title_ct = ?, search_text = ?, version = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ? AND status = ?',
      params: [sealer.stored(title), titleCt, sealer.stored(searchTextOf(title, details)), next, claim, ts, id, ctx.userId, row.version, row.status],
    },
    versionInsert(ctx, vNext, id, next, title, details, note, input.evidence, time, input.change, claim),
  ]);
  return getEntity(ctx, id);
}

/** active, outdated, disputed: the owner's assessment of the record itself (not a change in life). */
export async function setEntityStatus(ctx: LifeContext, id: string, status: 'active' | 'outdated' | 'disputed'): Promise<LifeEntityDetail> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'life_final', 'This record was deleted.');
  if (row.status !== status) {
    await audited(ctx, 'life_entities', id, 'life.entity_status_changed', { from: row.status, to: status }, (claim) => [
      { sql: 'UPDATE life_entities SET status = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ? AND version = ?', params: [status, claim, ctx.now.toISOString(), id, ctx.userId, row.status, row.version] },
    ]);
  }
  return getEntity(ctx, id);
}

export async function setEntityExcluded(ctx: LifeContext, id: string, excluded: boolean): Promise<LifeEntityDetail> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'life_final', 'This record was deleted.');
  if ((row.excluded === 1) !== excluded) {
    await audited(ctx, 'life_entities', id, excluded ? 'life.retrieval_excluded' : 'life.retrieval_included', {}, (claim) => [
      { sql: 'UPDATE life_entities SET excluded = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND excluded = ? AND status = ?', params: [excluded ? 1 : 0, claim, ctx.now.toISOString(), id, ctx.userId, row.excluded, row.status] },
    ]);
  }
  return getEntity(ctx, id);
}

/**
 * Family legacy (docs/FAMILY.md): the owner marks a live record shareable with family, or private again. A
 * classification only (no family access exists yet); audited without content.
 */
export async function setEntitySharing(ctx: LifeContext, id: string, sharing: Sharing): Promise<LifeEntityDetail> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'life_final', 'This record was deleted.');
  if (row.sharing !== sharing) {
    await audited(ctx, 'life_entities', id, sharing === 'family' ? 'life.marked_shareable' : 'life.marked_private', {}, (claim) => [
      { sql: 'UPDATE life_entities SET sharing = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND sharing = ? AND status = ?', params: [sharing, claim, ctx.now.toISOString(), id, ctx.userId, row.sharing, row.status] },
    ]);
  }
  return getEntity(ctx, id);
}

/**
 * Deletes a record: erases the title, details, notes and sources of the entity and of every version, and erases every
 * relationship that touches it (tombstones). Ids, types, times, version numbers and the audit entry remain.
 */
export async function deleteEntity(ctx: LifeContext, id: string): Promise<void> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'life_final', 'This record was already deleted.');
  const ts = ctx.now.toISOString();
  const links = await ctx.db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM life_links WHERE user_id = ? AND status <> 'deleted' AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?))",
    [ctx.userId, id, id],
  );
  const guard = 'EXISTS (SELECT 1 FROM life_entities WHERE id = ? AND user_id = ? AND status = ? AND version = ?)';
  const guardParams = [id, ctx.userId, row.status, row.version];
  // F10.6 dual-write: each erased version keeps details '{}', whose copy is bound to THAT version, so every unerased
  // version row is erased by its own statement (the set is fixed: a new version would move the entity and fail the
  // guard). Erased titles, notes and sources clear their copies.
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const unerased = (await versionsOf(ctx.db, ctx.userId, id)).filter((v) => v.erased_at === null);
  const versionErasures: SqlStatement[] = [];
  for (const v of unerased) {
    versionErasures.push({
      sql: `UPDATE life_entity_versions SET title = '', details = '{}', note = NULL, source_ref = NULL, title_ct = NULL, details_ct = ?, note_ct = NULL, source_ref_ct = NULL, erased_at = ?
            WHERE id = ? AND entity_id = ? AND user_id = ? AND version = ? AND erased_at IS NULL AND ${guard}`,
      params: [await sealer.seal('life_entity_versions', 'details', { rowId: v.id, recordVersion: v.version }, '{}'), ts, v.id, id, ctx.userId, v.version, ...guardParams],
    });
  }
  // Section 12: journaled write-ahead (intent, this erasure, committed); refused while the journal is unavailable.
  await journaledDeletion(ctx.db, { kind: 'life_entity', recordId: id, ownerId: ctx.userId }, ctx.now, () => audited(ctx, 'life_entities', id, 'life.entity_deleted', { type: row.type, from: row.status, versionsErased: row.version, linksErased: links?.n ?? 0 }, (claim) => [
    {
      sql: `UPDATE life_links SET status = 'deleted', note = NULL, source_ref = NULL, note_ct = NULL, source_ref_ct = NULL, updated_at = ?
            WHERE user_id = ? AND status <> 'deleted' AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?)) AND ${guard}`,
      params: [ts, ctx.userId, id, id, ...guardParams],
    },
    ...versionErasures,
    {
      sql: "UPDATE life_entities SET status = 'deleted', title = '', title_ct = NULL, search_text = '', sharing = 'private', erased_at = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ? AND version = ?",
      params: [ts, claim, ts, id, ctx.userId, row.status, row.version],
    },
  ]));
}

// ---- reading entities ---------------------------------------------------------------------------------------------

export const timeOf = (v: Pick<VersionRow, 'effective_time' | 'effective_precision' | 'end_time'>) =>
  v.effective_time ? { value: v.effective_time, precision: v.effective_precision ?? ('approximate' as const), end: v.end_time } : null;

export function versionInfo(v: VersionRow): LifeVersionInfo {
  const time = timeOf(v);
  return {
    version: v.version,
    title: v.title,
    details: parseDetails(v.details),
    note: v.note,
    evidence: {
      kind: v.evidence_kind,
      confidence: v.confidence,
      source: v.source_type ? { type: v.source_type, ref: v.source_ref } : null,
      basis: JSON.parse(v.basis) as string[],
      label: evidenceLabel(v, time ? { value: time.value, precision: time.precision } : null, v.recorded_at),
    },
    effectiveTime: time,
    recordedAt: v.recorded_at,
    change: v.change,
    erased: v.erased_at !== null,
  };
}

/**
 * The entity's life history: each created / evolved / progress / state / outcome version starts a state; a
 * correction replaces the record of the latest state (the state keeps its kind of change and lists its corrections).
 */
export function statesOf(versions: readonly VersionRow[]): LifeStateInfo[] {
  const states: { base: VersionRow; latest: VersionRow; correctedBy: number[] }[] = [];
  for (const v of [...versions].sort((a, b) => a.version - b.version)) {
    const last = states.at(-1);
    if (v.change === 'corrected' && last) {
      last.latest = v;
      last.correctedBy.push(v.version);
    } else states.push({ base: v, latest: v, correctedBy: [] });
  }
  return states.map((s, i) => ({ ...versionInfo(s.latest), change: s.base.change, correctedBy: s.correctedBy, current: i === states.length - 1 }));
}

/** What was recorded as true at a date: the latest dated state on or before it. Undated states cannot be placed. */
export function stateAsOf(states: readonly LifeStateInfo[], date: string): { date: string; state: LifeStateInfo | null; note: string } {
  const limit = endOfDay(date);
  const dated = states.filter((s) => s.effectiveTime && earliest(s.effectiveTime.value, s.effectiveTime.precision));
  const undated = states.length - dated.length;
  const before = dated
    .filter((s) => earliest(s.effectiveTime!.value, s.effectiveTime!.precision)! <= limit)
    .sort((a, b) => earliest(a.effectiveTime!.value, a.effectiveTime!.precision)!.localeCompare(earliest(b.effectiveTime!.value, b.effectiveTime!.precision)!) || a.version - b.version);
  const state = before.at(-1) ?? null;
  const parts: string[] = [];
  if (!state) parts.push(`No recorded state is dated on or before ${date}.`);
  else {
    const t = state.effectiveTime!;
    if (t.precision === 'approximate' || t.precision === 'year' || t.precision === 'month') {
      const lat = latest(t.value, t.precision);
      if (lat && lat > limit) parts.push(`This state is dated ${t.precision === 'approximate' ? 'approximately ' : ''}${t.value}, so it may have begun after ${date}.`);
      else if (t.precision === 'approximate') parts.push(`This state's date is approximate (${t.value}).`);
    }
  }
  if (undated > 0) parts.push(`${undated} recorded state${undated === 1 ? ' has' : 's have'} no known date and cannot be placed.`);
  return { date, state, note: parts.join(' ') || `Recorded as true on ${date}.` };
}

export function entityInfo(row: EntityRow, current: VersionRow | undefined): LifeEntityInfo {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    title: row.title,
    excludedFromRetrieval: row.excluded === 1,
    sharing: row.sharing,
    version: row.version,
    current: current ? versionInfo(current) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    erasedAt: row.erased_at,
  };
}

export async function getEntity(ctx: Reader, id: string, asOf?: string): Promise<LifeEntityDetail> {
  const row = await loadEntity(ctx.db, ctx.userId, id);
  const versions = await versionsOf(ctx.db, ctx.userId, id);
  const states = statesOf(versions);
  const linkRows = await openLinks(ctx.db, ctx.userId, await ctx.db.all<LinkRow>(
    `SELECT ${LINK_COLUMNS} FROM life_links WHERE user_id = ? AND status <> 'deleted' AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?)) ORDER BY created_at, rowid`,
    [ctx.userId, id, id],
  ));
  const links: LifeLinkInfo[] = [];
  for (const l of linkRows) links.push(await linkInfo(ctx, l));
  return {
    ...entityInfo(row, versions.find((v) => v.version === row.version)),
    versions: versions.map(versionInfo),
    states,
    links,
    relatedDecisions: row.type === 'decision' && LIVE.includes(row.status) ? await relatedDecisions(ctx, row, linkRows) : [],
    asOf: asOf ? stateAsOf(states, asOf) : null,
  };
}

export interface EntityFilters {
  type?: LifeEntityType[] | undefined;
  status?: LifeStatus[] | undefined;
  q?: string | undefined;
  excluded?: 'include' | 'only' | 'hide' | undefined;
  /** Family legacy: only records marked so. */
  sharing?: 'private' | 'family' | undefined;
  limit?: number | undefined;
}

const likeTerms = (q: string) => normalise(q).split(' ').filter(Boolean).slice(0, 8).map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);

export async function listEntities(ctx: Reader, filters: EntityFilters): Promise<LifeEntityInfo[]> {
  return (await searchEntities(ctx, filters)).entities;
}

/** listEntities with its search bound (`limited`: an encrypted search stopped at the section 7 limits). */
export async function searchEntities(ctx: Reader, filters: EntityFilters): Promise<{ entities: LifeEntityInfo[]; limited: boolean }> {
  const reader = await readerFor(ctx.db, ctx.userId);
  const where = ['e.user_id = ?'];
  const params: SqlValue[] = [ctx.userId];
  const statuses = filters.status ?? [...LIVE];
  where.push(`e.status IN (${statuses.map(() => '?').join(', ')})`);
  params.push(...statuses);
  if (filters.type && filters.type.length > 0) {
    where.push(`e.type IN (${filters.type.map(() => '?').join(', ')})`);
    params.push(...filters.type);
  }
  for (const t of reader.encrypted ? [] : likeTerms(filters.q ?? '')) {
    where.push("e.search_text LIKE ? ESCAPE '\\'");
    params.push(t);
  }
  if (filters.excluded === 'only') where.push('e.excluded = 1');
  if (filters.excluded === 'hide') where.push('e.excluded = 0');
  if (filters.sharing) {
    where.push('e.sharing = ?');
    params.push(filters.sharing);
  }
  const limit = Math.min(Math.max(filters.limit ?? 200, 1), 500);
  const select = `SELECT ${ENTITY_COLUMNS.split(', ').map((c) => `e.${c}`).join(', ')} FROM life_entities e WHERE ${where.join(' AND ')} ORDER BY e.updated_at DESC, e.rowid DESC`;
  const current = async (rows: EntityRow[]) => {
    const out: [EntityRow, VersionRow | undefined][] = [];
    for (const r of rows) {
      const v = await reader.openOne('life_entity_versions', await ctx.db.first<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? AND version = ?`, [r.id, ctx.userId, r.version]));
      out.push([r, v ?? undefined]);
    }
    return out;
  };
  if (!reader.encrypted) {
    const rows = await ctx.db.all<EntityRow>(`${select} LIMIT ?`, [...params, limit]);
    return { entities: (await current(rows)).map(([r, v]) => entityInfo(r, v)), limited: false };
  }
  // F10.8 decrypt-and-match: every word in the search text derived from the decrypted title and current details
  // (= search_text, which verifyBackfill guarantees), ASCII-case-insensitively as LIKE.
  const words = normalise(filters.q ?? '').split(' ').filter(Boolean).slice(0, 8);
  const found = await scan(
    (offset, n) => ctx.db.all<EntityRow>(`${select} LIMIT ? OFFSET ?`, [...params, n, offset]),
    async (batch) =>
      (await current(await reader.open('life_entities', batch))).filter(([r, v]) => {
        if (words.length === 0) return true;
        const text = v ? lifeSearchText(r.title, parseDetails(v.details)) : '';
        return words.every((w) => likeContains(text, w));
      }),
    limit,
  );
  return { entities: found.rows.map(([r, v]) => entityInfo(r, v)), limited: found.limited };
}

// ---- links --------------------------------------------------------------------------------------------------------

interface Endpoint {
  kind: 'entity' | 'memory';
  id: string;
}

/** The owner's live record at one end of a link, or a 400 (another owner's record is indistinguishable from none). */
async function endpoint(db: Database, userId: string, e: Endpoint, path: string): Promise<{ type: string }> {
  if (e.kind === 'entity') {
    const row = await db.first<{ type: string }>("SELECT type FROM life_entities WHERE id = ? AND user_id = ? AND status IN ('active', 'outdated', 'disputed')", [e.id, userId]);
    if (!row) throw invalid(path, 'No such life record.');
    return row;
  }
  const row = await db.first<{ kind: string }>("SELECT kind FROM memories WHERE id = ? AND user_id = ? AND status IN ('active', 'outdated', 'disputed')", [e.id, userId]);
  if (!row) throw invalid(path, 'No such memory (only confirmed memories can be linked).');
  return { type: 'memory' };
}

function checkRelation(relation: LifeRelation, fromType: string, toType: string): void {
  const rule = RELATION_RULES[relation];
  const fits = (allowed: readonly string[], type: string) => allowed.includes(type) || (type !== 'memory' && allowed.includes('any'));
  if (!fits(rule.from, fromType) || !fits(rule.to, toType)) throw invalid('relation', `"${RELATION_LABEL[relation]}" cannot link a ${fromType} to a ${toType}.`);
}

async function endpointInfo(db: Database, userId: string, kind: 'entity' | 'memory', id: string) {
  const reader = await readerFor(db, userId);
  if (kind === 'entity') {
    const r = await reader.openOne('life_entities', await db.first<{ id: string; title: string; type: string; status: string }>('SELECT id, title, type, status FROM life_entities WHERE id = ? AND user_id = ?', [id, userId]));
    return { kind, id, title: r?.title ?? '', type: r?.type ?? 'unknown', status: r?.status ?? 'deleted' };
  }
  const r = await reader.openOne('memories', await db.first<{ id: string; content: string; kind: string; status: string }>('SELECT id, content, kind, status FROM memories WHERE id = ? AND user_id = ?', [id, userId]));
  return { kind, id, title: r?.content ?? '', type: r ? `memory (${r.kind})` : 'memory', status: r?.status ?? 'deleted' };
}

/** The current recorded time of an entity (latest state), as [earliest, latest] instants, or null when unknown. */
async function spanOf(db: Database, userId: string, id: string): Promise<[string, string] | null> {
  const v = await db.first<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? AND version = (SELECT version FROM life_entities WHERE id = ? AND user_id = ?)`,
    [id, userId, id, userId],
  );
  if (!v?.effective_time || !v.effective_precision) return null;
  const a = earliest(v.effective_time, v.effective_precision);
  const b = latest(v.effective_time, v.effective_precision, v.end_time);
  return a && b ? [a, b] : null;
}

/** Other live links that disagree with this one, and dates that contradict an order. Never resolved silently. */
export async function contradictionsOf(db: Database, userId: string, l: Pick<LinkRow, 'id' | 'from_kind' | 'from_id' | 'to_kind' | 'to_id' | 'relation' | 'status'>): Promise<{ linkId: string | null; reason: string }[]> {
  if (!['active', 'disputed'].includes(l.status)) return [];
  const out: { linkId: string | null; reason: string }[] = [];
  if (l.relation === 'happened_at') {
    const others = await db.all<{ id: string }>(
      "SELECT id FROM life_links WHERE user_id = ? AND relation = 'happened_at' AND from_kind = ? AND from_id = ? AND to_id <> ? AND status IN ('active', 'disputed') AND id <> ?",
      [userId, l.from_kind, l.from_id, l.to_id, l.id],
    );
    for (const o of others) out.push({ linkId: o.id, reason: 'A different place is recorded for the same record.' });
  }
  if (l.relation === 'before') {
    const reverse = await db.all<{ id: string }>(
      "SELECT id FROM life_links WHERE user_id = ? AND relation = 'before' AND from_id = ? AND to_id = ? AND status IN ('active', 'disputed') AND id <> ?",
      [userId, l.to_id, l.from_id, l.id],
    );
    for (const o of reverse) out.push({ linkId: o.id, reason: 'The opposite order is also recorded.' });
    if (l.from_kind === 'entity' && l.to_kind === 'entity') {
      const a = await spanOf(db, userId, l.from_id);
      const b = await spanOf(db, userId, l.to_id);
      if (a && b && a[0] > b[1]) out.push({ linkId: null, reason: 'The recorded dates say the opposite order.' });
    }
  }
  return out;
}

export async function linkInfo(ctx: Reader, l: LinkRow): Promise<LifeLinkInfo> {
  return {
    id: l.id,
    from: await endpointInfo(ctx.db, ctx.userId, l.from_kind, l.from_id),
    to: await endpointInfo(ctx.db, ctx.userId, l.to_kind, l.to_id),
    relation: l.relation,
    status: l.status,
    note: l.note,
    evidence: {
      kind: l.evidence_kind,
      confidence: l.confidence,
      source: l.source_type ? { type: l.source_type, ref: l.source_ref } : null,
      basis: JSON.parse(l.basis) as string[],
      label: evidenceLabel(l, null, l.created_at),
    },
    supersedes: l.supersedes,
    contradictions: await contradictionsOf(ctx.db, ctx.userId, l),
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}

async function loadLink(db: Database, userId: string, id: string): Promise<LinkRow> {
  const row = await (await readerFor(db, userId)).openOne('life_links', await db.first<LinkRow>(`SELECT ${LINK_COLUMNS} FROM life_links WHERE id = ? AND user_id = ?`, [id, userId]));
  if (!row) throw linkNotFound();
  return row;
}

export async function getLink(ctx: Reader, id: string): Promise<LifeLinkInfo> {
  return linkInfo(ctx, await loadLink(ctx.db, ctx.userId, id));
}

export interface LinkInput {
  from: Endpoint;
  to: Endpoint;
  relation: LifeRelation;
  note?: string | null | undefined;
  evidence: LifeEvidence;
}

async function prepareLink(ctx: LifeContext, input: LinkInput, except: string | null): Promise<{ note: string | null }> {
  if (input.from.kind === input.to.kind && input.from.id === input.to.id) throw invalid('to', 'A record cannot be linked to itself.');
  const from = await endpoint(ctx.db, ctx.userId, input.from, 'from');
  const to = await endpoint(ctx.db, ctx.userId, input.to, 'to');
  checkRelation(input.relation, from.type, to.type);
  const note = input.note?.trim() || null;
  validateEvidence(RELATION_LABEL[input.relation], input.evidence, null, ctx.now.toISOString());
  if (input.evidence.kind === 'ai_interpretation') await assertBasis(ctx.db, ctx.userId, input.evidence.basis);
  const duplicate = await ctx.db.first(
    "SELECT id FROM life_links WHERE user_id = ? AND from_kind = ? AND from_id = ? AND to_kind = ? AND to_id = ? AND relation = ? AND status IN ('active', 'outdated', 'disputed') AND id <> ?",
    [ctx.userId, input.from.kind, input.from.id, input.to.kind, input.to.id, input.relation, except ?? ''],
  );
  if (duplicate) throw new AppError(409, 'duplicate_link', 'This relationship is already recorded.');
  return { note };
}

/** F10.6: the encrypted copies of a new link's note and source. */
const sealLink = async (ctx: LifeContext, id: string, input: LinkInput, note: string | null) => {
  const sealer = await sealerFor(ctx.db, ctx.userId);
  return { stored: sealer.stored, ct: await sealer.sealRow('life_links', { rowId: id }, { note, source_ref: input.evidence.source?.ref ?? null }) };
};

function linkInsert(ctx: LifeContext, sealed: { ct: Record<string, string | null>; stored: Sealer['stored'] }, id: string, input: LinkInput, note: string | null, supersedes: string | null, claim: string, condition?: { sql: string; params: SqlValue[] }): SqlStatement {
  const ts = ctx.now.toISOString();
  return {
    sql: `INSERT INTO life_links (id, user_id, from_kind, from_id, to_kind, to_id, relation, status, evidence_kind, confidence, source_type, source_ref, note, basis, supersedes, last_claim, created_at, updated_at, note_ct, source_ref_ct)
          SELECT ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${condition?.sql ?? '1'}`,
    params: [
      id, ctx.userId, input.from.kind, input.from.id, input.to.kind, input.to.id, input.relation, input.evidence.kind, input.evidence.confidence,
      input.evidence.source?.type ?? null, sealed.stored(input.evidence.source?.ref ?? null), sealed.stored(note), JSON.stringify(input.evidence.basis ?? []), supersedes, claim, ts, ts,
      sealed.ct['note_ct'] ?? null, sealed.ct['source_ref_ct'] ?? null, ...(condition?.params ?? []),
    ],
  };
}

/** Records a relationship (owner only). Returns it with any contradictions it creates (stored, flagged, not refused). */
export async function createLink(ctx: LifeContext, input: LinkInput): Promise<LifeLinkInfo> {
  const { note } = await prepareLink(ctx, input, null);
  const id = crypto.randomUUID();
  const ct = await sealLink(ctx, id, input, note);
  await audited(ctx, 'life_links', id, 'life.link_created', { relation: input.relation, fromKind: input.from.kind, toKind: input.to.kind, evidenceKind: input.evidence.kind }, (claim) => [linkInsert(ctx, ct, id, input, note, null, claim)]);
  return getLink(ctx, id);
}

/** A correction: a new link that supersedes this one. The old link stays, marked superseded, as history. */
export async function correctLink(ctx: LifeContext, id: string, input: Partial<Omit<LinkInput, 'evidence'>> & { evidence: LifeEvidence }): Promise<LifeLinkInfo> {
  const old = await loadLink(ctx.db, ctx.userId, id);
  if (!LIVE_LINK.includes(old.status)) throw new AppError(409, 'life_final', 'Only a current relationship can be corrected.');
  const next: LinkInput = {
    from: input.from ?? { kind: old.from_kind, id: old.from_id },
    to: input.to ?? { kind: old.to_kind, id: old.to_id },
    relation: input.relation ?? old.relation,
    note: input.note ?? null,
    evidence: input.evidence,
  };
  const { note } = await prepareLink(ctx, next, old.id);
  const newId = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const ct = await sealLink(ctx, newId, next, note);
  await audited(ctx, 'life_links', newId, 'life.link_corrected', { relation: next.relation, supersedes: old.id, evidenceKind: next.evidence.kind }, (claim) => [
    // The old link becomes history; the new one is written only if this batch superseded it (a concurrent correction
    // or status change makes the whole batch a no-op, and the audit entry, conditional on the new link, is not written).
    { sql: "UPDATE life_links SET status = 'superseded', last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ?", params: [claim, ts, old.id, ctx.userId, old.status] },
    linkInsert(ctx, ct, newId, next, note, old.id, claim, { sql: 'EXISTS (SELECT 1 FROM life_links WHERE id = ? AND last_claim = ?)', params: [old.id, claim] }),
  ]);
  return getLink(ctx, newId);
}

export async function setLinkStatus(ctx: LifeContext, id: string, status: 'active' | 'outdated' | 'disputed'): Promise<LifeLinkInfo> {
  const l = await loadLink(ctx.db, ctx.userId, id);
  if (!LIVE_LINK.includes(l.status)) throw new AppError(409, 'life_final', 'Only a current relationship can change status.');
  if (l.status !== status) {
    await audited(ctx, 'life_links', id, 'life.link_status_changed', { relation: l.relation, from: l.status, to: status }, (claim) => [
      { sql: 'UPDATE life_links SET status = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ?', params: [status, claim, ctx.now.toISOString(), id, ctx.userId, l.status] },
    ]);
  }
  return getLink(ctx, id);
}

/** Deletes a relationship: its note and source are erased; the row, relation and ends remain as a tombstone. */
export async function deleteLink(ctx: LifeContext, id: string): Promise<void> {
  const l = await loadLink(ctx.db, ctx.userId, id);
  if (l.status === 'deleted') throw new AppError(409, 'life_final', 'This relationship was already deleted.');
  await journaledDeletion(ctx.db, { kind: 'life_link', recordId: id, ownerId: ctx.userId }, ctx.now, () => audited(ctx, 'life_links', id, 'life.link_deleted', { relation: l.relation, from: l.status }, (claim) => [
    { sql: "UPDATE life_links SET status = 'deleted', note = NULL, source_ref = NULL, note_ct = NULL, source_ref_ct = NULL, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ?", params: [claim, ctx.now.toISOString(), id, ctx.userId, l.status] },
  ]));
}

// ---- decisions ----------------------------------------------------------------------------------------------------

const WORD_STOP = new Set('the and for with that this from into about over under have will would should could was were been being then than what when where which while after before decide decided decision choose chose'.split(' '));
const wordsOf = (text: string) => new Set(normalise(text).split(/[^a-z0-9']+/).filter((w) => w.length >= 4 && !WORD_STOP.has(w)));

/**
 * Other decisions related to this one: linked directly, linked to the same record, or sharing at least two words.
 * The reason says only what they share: it never claims that one decision caused another or caused an outcome.
 */
export async function relatedDecisions(ctx: Reader, row: EntityRow, links: readonly LinkRow[]): Promise<LifeEntityDetail['relatedDecisions']> {
  const others = await (await readerFor(ctx.db, ctx.userId)).open('life_entities', await ctx.db.all<EntityRow>(`SELECT ${ENTITY_COLUMNS} FROM life_entities WHERE user_id = ? AND type = 'decision' AND id <> ? AND status IN ('active', 'outdated', 'disputed')`, [ctx.userId, row.id]));
  const live = links.filter((l) => LIVE_LINK.includes(l.status));
  const neighbours = (ls: readonly LinkRow[], self: string) => new Set(ls.flatMap((l) => [l.from_id, l.to_id]).filter((x) => x !== self));
  const mine = neighbours(live, row.id);
  const myWords = wordsOf(row.title);
  const out: LifeEntityDetail['relatedDecisions'] = [];
  for (const o of others) {
    let reason: string | null = null;
    if (mine.has(o.id)) reason = 'Linked directly.';
    else {
      const theirs = await ctx.db.all<LinkRow>(
        `SELECT ${LINK_COLUMNS} FROM life_links WHERE user_id = ? AND status IN ('active', 'outdated', 'disputed') AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?))`,
        [ctx.userId, o.id, o.id],
      );
      const shared = [...neighbours(theirs, o.id)].filter((x) => mine.has(x));
      if (shared.length > 0) {
        const first = shared[0]!;
        const e = await endpointInfo(ctx.db, ctx.userId, 'entity', first);
        const title = e.status === 'deleted' ? (await endpointInfo(ctx.db, ctx.userId, 'memory', first)).title : e.title;
        reason = `Both are linked to ${JSON.stringify(title.slice(0, 80))}${shared.length > 1 ? ` and ${shared.length - 1} other record${shared.length > 2 ? 's' : ''}` : ''}.`;
      } else {
        const common = [...wordsOf(o.title)].filter((w) => myWords.has(w));
        if (common.length >= 2) reason = `Shares the words ${common.slice(0, 4).map((w) => JSON.stringify(w)).join(', ')}.`;
      }
    }
    if (!reason) continue;
    const v = await ctx.db.first<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? AND version = 1`, [o.id, ctx.userId]);
    out.push({ id: o.id, title: o.title, reason, effectiveTime: v?.effective_time ?? null });
  }
  return out.sort((a, b) => (a.effectiveTime ?? '9999').localeCompare(b.effectiveTime ?? '9999'));
}

// ---- timeline -----------------------------------------------------------------------------------------------------

export interface TimelineFilters {
  types?: string[] | undefined;
  from?: string | undefined;
  to?: string | undefined;
  q?: string | undefined;
  status?: LifeStatus[] | undefined;
  memories?: boolean | undefined;
}

/**
 * The owner's life in time order: every state of every life record, and every memory whose event time is recorded.
 * Sorted by the earliest instant each time can mean; a coarser time sorts before finer times inside it. Records with
 * no known time are listed separately (`undated`), never placed on a guessed date.
 */
export async function timeline(ctx: Reader, filters: TimelineFilters): Promise<TimelineResponse> {
  const statuses = filters.status ?? [...LIVE];
  const words = normalise(filters.q ?? '').split(' ').filter(Boolean);
  const matches = (text: string) => words.every((w) => normalise(text).includes(w));
  const typeOk = (t: string) => !filters.types || filters.types.length === 0 || filters.types.includes(t);
  const from = filters.from ? earliest(filters.from, filters.from.length > 10 ? 'instant' : 'day') : null;
  const to = filters.to ? endOfDay(filters.to) : null;
  const inRange = (start: string, end: string) => (!from || end >= from) && (!to || start <= to);
  const items: (TimelineItem & { _end: string })[] = [];
  const undated: LifeEntityInfo[] = [];

  const rows = await (await readerFor(ctx.db, ctx.userId)).open('life_entities', await ctx.db.all<EntityRow>(
    `SELECT ${ENTITY_COLUMNS} FROM life_entities WHERE user_id = ? AND status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at, rowid`,
    [ctx.userId, ...statuses],
  ));
  for (const row of rows) {
    if (!typeOk(row.type)) continue;
    const versions = await versionsOf(ctx.db, ctx.userId, row.id);
    const states = statesOf(versions);
    if (words.length > 0 && !states.some((s) => matches(`${s.title} ${s.details.description ?? ''} ${s.note ?? ''}`))) continue;
    let placed = 0;
    for (const s of states) {
      if (!s.effectiveTime) continue;
      const start = earliest(s.effectiveTime.value, s.effectiveTime.precision);
      const end = latest(s.effectiveTime.value, s.effectiveTime.precision, s.effectiveTime.end);
      if (!start || !end) continue;
      placed++;
      if (!inRange(start, end)) continue;
      items.push({
        key: `entity:${row.id}:${s.version}`,
        source: 'entity',
        id: row.id,
        type: row.type,
        title: s.title,
        change: s.change,
        version: s.version,
        current: s.current,
        corrected: s.correctedBy.length > 0,
        time: s.effectiveTime,
        sortKey: start,
        approximate: s.effectiveTime.precision === 'approximate',
        recordedAt: s.recordedAt,
        evidence: s.evidence,
        status: row.status,
        excludedFromRetrieval: row.excluded === 1,
        _end: end,
      });
    }
    if (placed === 0 && !from && !to) undated.push(entityInfo(row, versions.find((v) => v.version === row.version)));
  }

  let unplacedMemories = 0;
  if (filters.memories !== false && typeOk('memory')) {
    type MemRow = { id: string; kind: string; content: string; status: string; excluded: number; version: number; v_id: string; event_time: string | null; event_precision: string | null; recorded_at: string; evidence_kind: KnowledgeKind; confidence: Confidence; source_type: 'owner' | 'document' | 'conversation' | null; source_ref: string | null; basis: string };
    const raw = await ctx.db.all<MemRow>(
      `SELECT m.id, m.kind, m.content, m.status, m.excluded, m.version, v.id AS v_id, v.event_time, v.event_precision, v.recorded_at, v.evidence_kind, v.confidence, v.source_type, v.source_ref, v.basis
       FROM memories m JOIN memory_versions v ON v.memory_id = m.id AND v.user_id = m.user_id AND v.version = m.version
       WHERE m.user_id = ? AND m.status IN ('active', 'outdated', 'disputed') AND v.event_time IS NOT NULL ORDER BY m.created_at, m.rowid`,
      [ctx.userId],
    );
    // F10.8: each table's fields through its own binding (the memory's content, the version's source).
    const reader = await readerFor(ctx.db, ctx.userId);
    const sources = new Map((await reader.open('memory_versions', raw.map((r) => ({ id: r.v_id, source_ref: r.source_ref })))).map((v) => [v.id, v.source_ref]));
    const mems = (await reader.open('memories', raw.map(({ source_ref: _s, ...m }) => m))).map((m) => ({ ...m, source_ref: sources.get(m.v_id) ?? null }));
    for (const m of mems) {
      const precision = (m.event_precision ?? 'approximate') as LifeTime['precision'];
      const start = earliest(m.event_time!, precision);
      const end = latest(m.event_time!, precision);
      if (!start || !end) {
        unplacedMemories++;
        continue;
      }
      if (!inRange(start, end) || (words.length > 0 && !matches(m.content))) continue;
      const time = { value: m.event_time!, precision };
      items.push({
        key: `memory:${m.id}:${m.version}`,
        source: 'memory',
        id: m.id,
        type: m.kind,
        title: m.content,
        change: 'memory',
        version: m.version,
        current: true,
        corrected: m.version > 1,
        time: { ...time, end: null },
        sortKey: start,
        approximate: precision === 'approximate',
        recordedAt: m.recorded_at,
        evidence: {
          kind: m.evidence_kind,
          confidence: m.confidence,
          source: m.source_type ? { type: m.source_type, ref: m.source_ref } : null,
          basis: JSON.parse(m.basis) as string[],
          label: evidenceLabel(m, time, m.recorded_at),
        },
        status: m.status,
        excludedFromRetrieval: m.excluded === 1,
        _end: end,
      });
    }
  }
  // Earliest instant first; for the same start, the wider (coarser) period first; then record time; then key.
  items.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || b._end.localeCompare(a._end) || a.recordedAt.localeCompare(b.recordedAt) || a.key.localeCompare(b.key));
  return { items: items.slice(0, 1000).map(({ _end: _ignored, ...item }) => item), undated, unplacedMemories };
}

// ---- export -------------------------------------------------------------------------------------------------------

/** Every life record with its full history and every relationship (tombstones included, erased text stays erased). */
export async function exportLife(ctx: LifeContext): Promise<LifeExport> {
  const ids = await ctx.db.all<{ id: string }>('SELECT id FROM life_entities WHERE user_id = ? ORDER BY created_at, rowid', [ctx.userId]);
  const entities: LifeEntityDetail[] = [];
  for (const r of ids) {
    const detail = await getEntity(ctx, r.id);
    entities.push({ ...detail, links: [], relatedDecisions: [] });
  }
  const linkRows = await openLinks(ctx.db, ctx.userId, await ctx.db.all<LinkRow>(`SELECT ${LINK_COLUMNS} FROM life_links WHERE user_id = ? ORDER BY created_at, rowid`, [ctx.userId]));
  const links: LifeLinkInfo[] = [];
  for (const l of linkRows) links.push(await linkInfo(ctx, l));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ entities, links }))));
  return {
    format: 'evie-life-export',
    formatVersion: 1,
    exportedAt: ctx.now.toISOString(),
    ownerId: ctx.userId,
    entities,
    links,
    sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
  };
}
