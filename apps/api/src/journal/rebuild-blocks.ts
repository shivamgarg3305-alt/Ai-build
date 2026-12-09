// Rebuild blocks (P2 markers and manifests, P3 gate, P4 audit events). docs/ENCRYPTION.md section 12, "Recovery".
//
// A block in the journal:   begin marker, its rebuilt entries (all in one journal transaction), later an end marker.
// Its audit entries (primary audit chain, entity 'deletion_journal_rebuild', id = the rebuild id):
//   deletion_journal.rebuild_prepared    after the block's entries: names the block's last seq and mac
//   deletion_journal.rebuild_completed   after an end marker 'completed': names that marker's seq and mac
//   deletion_journal.rebuild_aborted     before an end marker 'aborted': names the block's last seq and mac
// An end marker names (audit_ref) the audit entry written BEFORE it, so nothing refers to a record that does not exist
// yet. The two databases share no transaction: every gap between the steps leaves a state the gate refuses.
//
// Valid blocks (anything else keeps deletion paused and makes replay refuse entirely):
//   end 'completed'  exactly one matching prepared (audit_ref = it), exactly one matching completed, no aborted
//   end 'aborted'    exactly one matching aborted (audit_ref = it), at most one matching prepared, no completed
import { verifyAuditChain, withAuditChain } from '../auth/audit';
import type { Database } from '../db/types';
import type { SessionKey } from '../env';
import { commitmentVerdict } from '../crypto/commitment';
import { isCommitmentMarker, type DeletionJournal, type EvidenceClass, type JournalEntry, type JournalGateCode, type JournalKind } from './deletion-journal';

// ---- categories ---------------------------------------------------------------------------------------------------

/** Confirmed: a tombstone (or an absence) PLUS matching evidence in the verified audit chain, or a verified prior entry. */
export const CONFIRMED_CATEGORIES = ['tombstone_audited', 'tombstone_cascade_audited', 'tombstone_provider_audited', 'audit_absent', 'action_succeeded_absent', 'prior_journal'] as const;
/** Inferred: each needs its own typed owner approval before it is written; never described as confirmed. */
export const INFERRED_CATEGORIES = [
  'inferred_conversation_reference',
  'inferred_preference_added_absent',
  'inferred_preference_reconciled_lookup',
  'inferred_preference_reconciled_owner',
  'inferred_prechain_audit',
] as const;
/** Report-only: preserved for investigation, NEVER written to the journal, never replayed. */
export const REPORT_ONLY_CATEGORIES = ['unaudited_tombstone', 'tombstone_audit_mismatch'] as const;
export type ConfirmedCategory = (typeof CONFIRMED_CATEGORIES)[number];
export type InferredCategory = (typeof INFERRED_CATEGORIES)[number];
export type ReportOnlyCategory = (typeof REPORT_ONLY_CATEGORIES)[number];
export type EvidenceCategory = ConfirmedCategory | InferredCategory;

export const classOf = (category: string): EvidenceClass | null =>
  (CONFIRMED_CATEGORIES as readonly string[]).includes(category) ? 'confirmed' : (INFERRED_CATEGORIES as readonly string[]).includes(category) ? 'inferred' : null;

/** The typed approval for one inferred category, e.g. "INCLUDE INFERRED CONVERSATION REFERENCE". */
export const approvalPhrase = (category: InferredCategory) => `INCLUDE ${category.replace(/_/g, ' ').toUpperCase()}`;

// ---- markers and manifests ----------------------------------------------------------------------------------------

export interface BeginMarker {
  v: 1;
  mode: 'initialise' | 'rebuild';
  keyVersion: string;
  manifestDigest: string;
  entries: number;
  counts: Record<string, number>;
  approved: InferredCategory[];
}
export interface EndMarker {
  v: 1;
  status: 'completed' | 'aborted';
  auditRef: { seq: number; mac: string };
  manifestDigest: string;
}

/** Canonical JSON: keys sorted at every level. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface ManifestItem {
  kind: JournalKind;
  record_id: string;
  owner_id: string;
  evidence_class: EvidenceClass;
  category: string;
  evidence: string;
}

/** SHA-256 over the sorted evidence list (ids and codes only), and the counts per category. */
export async function manifestOf(items: readonly ManifestItem[]): Promise<{ digest: string; counts: Record<string, number> }> {
  const lines = items.map((i) => JSON.stringify([i.kind, i.record_id, i.owner_id, i.evidence_class, i.category, i.evidence])).sort();
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n'))));
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.category] = (counts[i.category] ?? 0) + 1;
  return { digest: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''), counts };
}

// ---- parsing the journal into blocks ------------------------------------------------------------------------------

export interface Block {
  rebuildId: string;
  begin: JournalEntry;
  beginMarker: BeginMarker | null;
  entries: JournalEntry[];
  end: JournalEntry | null;
  endMarker: EndMarker | null;
  /** The block's last row before the end marker (begin if it has no entries). */
  last: JournalEntry;
  /** Structural problems found while parsing (the block is invalid). */
  problems: string[];
}

function parseJson<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * Splits the journal into blocks. Nothing may be written between a begin marker and its end marker: the entries are
 * written with the begin in one transaction, and deletion stays paused until the block is closed. Any interleaving,
 * stray format-2 row, nested begin or reused rebuild id is a structural problem.
 */
export function parseBlocks(rows: readonly JournalEntry[]): { blocks: Block[]; stray: number[] } {
  const blocks: Block[] = [];
  const stray: number[] = [];
  const seen = new Set<string>();
  let open: Block | null = null;
  for (const r of rows) {
    const fmt = r.format ?? 1;
    // F10.12: a commitment marker is neither a block row nor a deletion; like a live entry, it may not interleave a block.
    if (isCommitmentMarker(r)) {
      if (open) open.problems.push('interleaved_live_entry');
      continue;
    }
    if (r.kind === 'journal_rebuild' && r.phase === 'begin') {
      if (open) open.problems.push('nested_begin');
      const id = r.rebuild_id ?? '';
      const block: Block = { rebuildId: id, begin: r, beginMarker: parseJson<BeginMarker>(r.marker), entries: [], end: null, endMarker: null, last: r, problems: [] };
      if (seen.has(id)) block.problems.push('duplicate_rebuild_id');
      seen.add(id);
      if (!block.beginMarker || block.beginMarker.v !== 1) block.problems.push('begin_unreadable');
      blocks.push(block);
      open = block;
      continue;
    }
    if (r.kind === 'journal_rebuild' && r.phase === 'end') {
      const target = blocks.find((b) => b.rebuildId === r.rebuild_id && !b.end);
      if (!target || target !== open) {
        stray.push(r.seq);
        continue;
      }
      target.end = r;
      target.endMarker = parseJson<EndMarker>(r.marker);
      if (!target.endMarker || target.endMarker.v !== 1 || !['completed', 'aborted'].includes(target.endMarker.status)) target.problems.push('end_unreadable');
      open = null;
      continue;
    }
    if (fmt === 2) {
      if (!open || r.rebuild_id !== open.rebuildId) {
        stray.push(r.seq);
        continue;
      }
      open.entries.push(r);
      open.last = r;
      continue;
    }
    // A live (format 1) entry while a block is open: written between a block and its end.
    if (open) open.problems.push('interleaved_live_entry');
  }
  return { blocks, stray };
}

// ---- audit entries -------------------------------------------------------------------------------------------------

export const REBUILD_EVENTS = {
  prepared: 'deletion_journal.rebuild_prepared',
  completed: 'deletion_journal.rebuild_completed',
  aborted: 'deletion_journal.rebuild_aborted',
} as const;
export const REBUILD_ENTITY = 'deletion_journal_rebuild';

export interface RebuildAudit {
  event: string;
  rebuildId: string;
  seq: number;
  mac: string;
  metadata: Record<string, unknown>;
  chained: boolean;
}

/** Every rebuild audit entry, from the primary database (call only after the chain verified). */
export async function rebuildAudits(db: Database): Promise<RebuildAudit[]> {
  const rows = await db.all<{ event: string; entity_id: string | null; chain_seq: number | null; mac: string | null; metadata: string }>(
    'SELECT event, entity_id, chain_seq, mac, metadata FROM audit_logs WHERE entity_type = ? AND event IN (?, ?, ?) ORDER BY chain_seq',
    [REBUILD_ENTITY, REBUILD_EVENTS.prepared, REBUILD_EVENTS.completed, REBUILD_EVENTS.aborted],
  );
  return rows.map((r) => ({ event: r.event, rebuildId: r.entity_id ?? '', seq: r.chain_seq ?? -1, mac: r.mac ?? '', metadata: parseJson<Record<string, unknown>>(r.metadata) ?? {}, chained: r.chain_seq !== null }));
}

/**
 * Writes one rebuild audit entry, unless one already exists for this rebuild id and event (then it is returned as is:
 * recovery never writes a second one). Returns its chain position and mac.
 */
export async function writeRebuildAudit(
  db: Database,
  keys: readonly SessionKey[],
  ownerId: string,
  kind: keyof typeof REBUILD_EVENTS,
  rebuildId: string,
  metadata: Record<string, unknown>,
  now: Date,
): Promise<{ seq: number; mac: string; existed: boolean }> {
  const existing = (await rebuildAudits(db)).filter((a) => a.event === REBUILD_EVENTS[kind] && a.rebuildId === rebuildId);
  if (existing.length > 1) throw new BlockError('rebuild_audit_duplicate');
  if (existing[0]) return { seq: existing[0].seq, mac: existing[0].mac, existed: true };
  const id = await withAuditChain(db, keys, async (link) => {
    const entry = await link.insert({ userId: ownerId, event: REBUILD_EVENTS[kind], entityType: REBUILD_ENTITY, entityId: rebuildId, metadata }, now);
    return { statements: [entry.statement], result: entry.id };
  });
  const row = await db.first<{ chain_seq: number; mac: string }>('SELECT chain_seq, mac FROM audit_logs WHERE id = ?', [id]);
  if (!row) throw new BlockError('rebuild_unrecorded');
  return { seq: row.chain_seq, mac: row.mac, existed: false };
}

export class BlockError extends Error {
  constructor(readonly code: JournalGateCode | string) {
    super(code);
  }
}

// ---- validation ----------------------------------------------------------------------------------------------------

export type BlockVerdict = { state: 'completed' | 'aborted'; rebuildId: string } | { state: 'invalid'; rebuildId: string; code: JournalGateCode };

const sameRef = (ref: { seq: number; mac: string } | undefined, a: RebuildAudit | undefined) => !!ref && !!a && ref.seq === a.seq && ref.mac === a.mac;

/** The block's own content: markers, keys, categories, approvals, manifest. */
async function contentProblem(b: Block): Promise<JournalGateCode | null> {
  if (b.problems.length) return 'rebuild_block_invalid';
  const m = b.beginMarker!;
  const keyVersion = m.keyVersion;
  for (const r of [b.begin, ...b.entries, ...(b.end ? [b.end] : [])]) if (r.key_version !== keyVersion) return 'rebuild_block_invalid';
  for (const e of b.entries) {
    const cls = e.category ? classOf(e.category) : null;
    if (!cls || cls !== e.evidence_class) return 'rebuild_block_invalid'; // report-only or unknown categories included
    if (cls === 'inferred' && !m.approved.includes(e.category as InferredCategory)) return 'rebuild_block_invalid';
  }
  const manifest = await manifestOf(b.entries.map((e) => ({ kind: e.kind as JournalKind, record_id: e.record_id, owner_id: e.owner_id, evidence_class: e.evidence_class!, category: e.category!, evidence: e.evidence! })));
  if (manifest.digest !== m.manifestDigest || b.entries.length !== m.entries || canonical(manifest.counts) !== canonical(m.counts)) return 'rebuild_manifest_mismatch';
  if (b.endMarker && b.endMarker.manifestDigest !== m.manifestDigest) return 'rebuild_manifest_mismatch';
  return null;
}

function preparedMatches(b: Block, p: RebuildAudit): boolean {
  const md = p.metadata;
  return (
    md['lastSeq'] === b.last.seq &&
    md['lastMac'] === b.last.mac &&
    md['manifestDigest'] === b.beginMarker!.manifestDigest &&
    md['keyVersion'] === b.beginMarker!.keyVersion &&
    canonical(md['approved'] ?? []) === canonical(b.beginMarker!.approved)
  );
}

export async function validateBlock(b: Block, audits: readonly RebuildAudit[]): Promise<BlockVerdict> {
  const invalid = (code: JournalGateCode): BlockVerdict => ({ state: 'invalid', rebuildId: b.rebuildId, code });
  const content = await contentProblem(b);
  if (content) return invalid(content);
  const mine = audits.filter((a) => a.rebuildId === b.rebuildId);
  if (mine.some((a) => !a.chained)) return invalid('rebuild_audit_conflict');
  const P = mine.filter((a) => a.event === REBUILD_EVENTS.prepared);
  const C = mine.filter((a) => a.event === REBUILD_EVENTS.completed);
  const A = mine.filter((a) => a.event === REBUILD_EVENTS.aborted);
  if (P.length > 1 || C.length > 1 || A.length > 1) return invalid('rebuild_audit_duplicate');
  if (P[0] && !preparedMatches(b, P[0])) return invalid('rebuild_audit_conflict');
  if (!b.end) {
    // R-a writes the aborted entry BEFORE the end marker: a matching aborted entry without its marker is still an
    // incomplete (recoverable) block; a completed entry, or an aborted one naming another position, is not.
    if (C.length) return invalid('rebuild_audit_conflict');
    if (A[0] && (A[0].metadata['lastSeq'] !== b.last.seq || A[0].metadata['lastMac'] !== b.last.mac)) return invalid('rebuild_audit_conflict');
    return invalid('rebuild_incomplete');
  }
  const end = b.endMarker!;
  if (end.status === 'completed') {
    if (A.length) return invalid('rebuild_audit_conflict');
    if (!P[0] || !sameRef(end.auditRef, P[0])) return invalid(P[0] ? 'rebuild_audit_conflict' : 'rebuild_unrecorded');
    if (!C[0]) return invalid('rebuild_unrecorded');
    if (C[0].metadata['endSeq'] !== b.end.seq || C[0].metadata['endMac'] !== b.end.mac) return invalid('rebuild_audit_conflict');
    return { state: 'completed', rebuildId: b.rebuildId };
  }
  if (C.length) return invalid('rebuild_audit_conflict');
  if (!A[0]) return invalid('rebuild_unrecorded');
  if (!sameRef(end.auditRef, A[0]) || A[0].metadata['lastSeq'] !== b.last.seq || A[0].metadata['lastMac'] !== b.last.mac) return invalid('rebuild_audit_conflict');
  return { state: 'aborted', rebuildId: b.rebuildId };
}

export interface GateReport {
  ok: boolean;
  code: JournalGateCode | null;
  blocks: BlockVerdict[];
}

/**
 * Every block valid, no stray format-2 row, and no completed or aborted audit entry naming a block that is not in this
 * journal (the journal was swapped). A prepared entry without its block is harmless (a rebuild that never installed).
 */
export async function validateJournalBlocks(rows: readonly JournalEntry[], audits: readonly RebuildAudit[]): Promise<GateReport> {
  const { blocks, stray } = parseBlocks(rows);
  const verdicts: BlockVerdict[] = [];
  for (const b of blocks) verdicts.push(await validateBlock(b, audits));
  const ids = new Set(blocks.map((b) => b.rebuildId));
  let code: JournalGateCode | null = stray.length ? 'rebuild_block_invalid' : null;
  for (const v of verdicts) if (!code && v.state === 'invalid') code = v.code;
  if (!code && audits.some((a) => a.event === REBUILD_EVENTS.completed && !ids.has(a.rebuildId))) code = 'rebuild_audit_conflict';
  return { ok: code === null, code, blocks: verdicts };
}

/**
 * P3: the full startup gate. Deletion resumes only if ALL hold: the whole journal verifies, the whole audit chain
 * verifies, and every rebuild block is valid against it. Sets the journal's failed/gate state accordingly (fail closed:
 * an exception also pauses deletion). Returns codes only.
 */
export async function gateCheck(journal: DeletionJournal, primary: Database, auditKeys: readonly SessionKey[]): Promise<{ journal: 'verified' | 'failed'; audit: string; gate: GateReport | null; code: string | null }> {
  try {
    const v = await journal.verify();
    if (v.status !== 'verified') return { journal: 'failed', audit: 'not_checked', gate: null, code: v.failures[0]?.code ?? 'mac_invalid' };
    const audit = await verifyAuditChain(primary, auditKeys);
    if (audit.status !== 'verified') {
      journal.setGate('audit_unverified');
      return { journal: 'verified', audit: audit.status, gate: null, code: 'audit_unverified' };
    }
    const entries = await journal.entries();
    const gate = await validateJournalBlocks(entries, await rebuildAudits(primary));
    // F10.12 Stage C preparation part 2: the primary database and the journal must establish ONE commitment state (none,
    // or the same commitment at the same generation). Pending, behind, missing, mismatched or invalid evidence pauses
    // deletion here, and refuses backups, restores and maintenance commands that run this gate.
    const commitment = gate.code ? null : (await commitmentVerdict(primary, entries)).code;
    const code: JournalGateCode | null = gate.code ?? commitment;
    journal.setGate(code);
    return { journal: 'verified', audit: 'verified', gate, code };
  } catch {
    journal.setGate('audit_unverified');
    return { journal: 'failed', audit: 'error', gate: null, code: 'audit_unverified' };
  }
}
