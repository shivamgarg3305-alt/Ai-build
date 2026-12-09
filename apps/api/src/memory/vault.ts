// The lifetime memory vault (F5). Single owner; every function takes the owner id from the server-side session and
// scopes every statement by it. Migration 0014's triggers are the second layer (owner only, legal transitions only,
// append-only versions, erasure as the only permitted change to a version).
//
//   evidence      each version carries the F3 evidence classification and provenance, validated by claimSchema
//                 (evidence.ts): an interpretation can never carry the confidence of a fact, an owner statement needs
//                 the owner as source, and so on. There is no second evidence system.
//   versions      a correction is a NEW version; earlier versions are kept and can be inspected. The memory row holds
//                 the current content (what search and retrieval use).
//   duplicates    the same normalised content as a live memory is refused (owner) or skipped (capture).
//   conflicts     the same subject and attribute with different content is stored AND flagged; never overwritten.
//   status        candidate (captured, awaiting the owner) -> active | rejected; active / outdated / disputed;
//                 any live status -> deleted. Rejected and deleted are final.
//   erasure       rejecting or deleting replaces the content of the memory and of every version with '' (tombstone).
//   audit         every change is written in one batch with its F2.5 audit-chain entry; no content in the audit log.
import type { MemoryCategory, MemoryDetail, MemoryExport, MemoryInfo, MemoryStatus, MemoryVersionInfo, Sharing } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { sealerFor, type Sealer } from '../crypto/dual-write';
import { journaledDeletion } from '../journal/deletion-journal';
import { likeContains, readerFor, scan } from '../crypto/encrypted-read';
import { lookupMemoryConflicts, lookupMemoryDuplicates } from '../crypto/keyed-lookup';
import { normalise } from '../crypto/search-text';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';
import { claimSchema, CONFIDENCE_CAP, type Confidence, type KnowledgeKind } from '../assistant/evidence';
import { screenInstruction } from '../assistant/guard';

export interface VaultContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
}

export interface EvidenceInput {
  kind: KnowledgeKind;
  confidence: Confidence;
  source: { type: 'owner' | 'document' | 'conversation'; ref: string } | null;
  conversationId?: string | null;
  messageId?: string | null;
  /** For an interpretation: the memories it was inferred from. */
  basis?: string[];
}

export interface CreateInput {
  category: MemoryCategory;
  content: string;
  subject?: string | null;
  attribute?: string | null;
  evidence: EvidenceInput;
  eventTime?: { value: string; precision: 'instant' | 'day' | 'month' | 'year' | 'approximate' } | null;
  status: 'active' | 'candidate';
  change: 'created' | 'captured';
}

interface MemoryRow {
  id: string;
  kind: MemoryCategory;
  content: string;
  status: MemoryStatus;
  version: number;
  excluded: number;
  sharing: Sharing;
  subject: string | null;
  attribute: string | null;
  created_at: string;
  updated_at: string;
  erased_at: string | null;
}

interface VersionRow {
  id: string;
  memory_id: string;
  version: number;
  content: string;
  evidence_kind: KnowledgeKind;
  confidence: Confidence;
  source_type: 'owner' | 'document' | 'conversation' | null;
  source_ref: string | null;
  source_conversation_id: string | null;
  source_message_id: string | null;
  basis: string;
  event_time: string | null;
  event_precision: 'instant' | 'day' | 'month' | 'year' | 'approximate' | null;
  recorded_at: string;
  change: string;
  reason: string | null;
  created_at: string;
  erased_at: string | null;
}

export const MEMORY_MAX_CHARS = 2000;
const LIVE: readonly MemoryStatus[] = ['candidate', 'active', 'outdated', 'disputed'];
const MEMORY_COLUMNS = 'id, kind, content, status, version, excluded, sharing, subject, attribute, created_at, updated_at, erased_at';
const VERSION_COLUMNS =
  'id, memory_id, version, content, evidence_kind, confidence, source_type, source_ref, source_conversation_id, source_message_id, basis, event_time, event_precision, recorded_at, change, reason, created_at, erased_at';

/** Lower case, single spaces, no surrounding punctuation: for duplicate detection and keyword search. */
export { normalise }; // (defined in crypto/search-text since F10.8, unchanged)
const normaliseKey = (text: string | null | undefined) => (text ? normalise(text).slice(0, 100) || null : null);

const notFound = () => AppError.notFound('Memory not found.');
const conflictError = () => new AppError(409, 'memory_conflict', 'This memory was changed by another request. Reload and try again.');

/** Validates evidence and provenance through the F3 claim validator. Throws 400 with the reasons. */
function validateEvidence(content: string, evidence: EvidenceInput, eventTime: CreateInput['eventTime'], recordedAt: string): void {
  const parsed = claimSchema.safeParse({
    id: 'candidate',
    subject: 'memory',
    attribute: 'content',
    value: content,
    kind: evidence.kind,
    source: evidence.source ? { type: evidence.source.type, ref: evidence.source.ref } : null,
    basis: evidence.basis ?? [],
    eventTime: eventTime ?? null,
    recordedAt,
    confidence: evidence.confidence,
    supersedes: null,
  });
  if (!parsed.success) throw AppError.validation(parsed.error.issues.map((i) => ({ path: 'evidence', message: i.message })));
}

async function load(db: Database, userId: string, id: string): Promise<MemoryRow> {
  // F10.8: from the encrypted copies while encrypted reads are on (fail closed; never the plaintext then).
  const row = await (await readerFor(db, userId)).openOne('memories', await db.first<MemoryRow>(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE id = ? AND user_id = ?`, [id, userId]));
  if (!row) throw notFound();
  return row;
}

async function currentVersion(db: Database, userId: string, row: MemoryRow): Promise<VersionRow | null> {
  return (await readerFor(db, userId)).openOne('memory_versions', await db.first<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM memory_versions WHERE memory_id = ? AND user_id = ? AND version = ?`, [row.id, userId, row.version]));
}

/** Live memories with the same normalised content (duplicates). */
export async function duplicatesOf(db: Database, userId: string, content: string, except?: string): Promise<string[]> {
  // F10.8: through the keyed content hash (F10.7) while encrypted reads are on: the same answer, no plaintext read.
  const reader = await readerFor(db, userId);
  if (reader.encrypted) return lookupMemoryDuplicates(db, await reader.keys(), userId, content, except);
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM memories WHERE user_id = ? AND search_text = ? AND status IN ('candidate', 'active', 'outdated', 'disputed') AND id <> ?`,
    [userId, normalise(content), except ?? ''],
  );
  return rows.map((r) => r.id);
}

/** Live memories about the same subject and attribute whose content differs (contradictions). */
export async function conflictsOf(db: Database, userId: string, subject: string | null, attribute: string | null, content: string, except?: string): Promise<string[]> {
  if (!subject || !attribute) return [];
  const reader = await readerFor(db, userId);
  if (reader.encrypted) return lookupMemoryConflicts(db, await reader.keys(), userId, subject, attribute, content, except);
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM memories WHERE user_id = ? AND subject = ? AND attribute = ? AND search_text <> ? AND status IN ('candidate', 'active', 'disputed') AND id <> ?`,
    [userId, subject, attribute, normalise(content), except ?? ''],
  );
  return rows.map((r) => r.id);
}

async function assertBasis(db: Database, userId: string, basis: string[] | undefined): Promise<void> {
  for (const id of basis ?? []) {
    if (!(await db.first("SELECT id FROM memories WHERE id = ? AND user_id = ? AND status IN ('active', 'outdated', 'disputed')", [id, userId]))) {
      throw AppError.validation([{ path: 'evidence.basis', message: 'An interpretation can only be based on existing memories.' }]);
    }
  }
}

/** One audited, atomic change: `statements` then the audit entry, conditional on the claim the statements wrote. */
async function audited(ctx: VaultContext, memoryId: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<boolean> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: 'memory', entityId: memoryId, metadata },
      ctx.now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM memories WHERE id = ? AND last_claim = ?)', params: [memoryId, claim] } },
    );
    return { statements: [...build(claim), audit.statement], result: audit.id };
  }).catch((error: unknown) => {
    if (/invalid_memory|append_only|owner_required/.test(error instanceof Error ? error.message : String(error))) throw conflictError();
    throw error;
  });
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** F10.6: a new version row's id and the encrypted copies of its content, source and reason (bound to that version). */
interface SealedVersion {
  id: string;
  ct: Record<string, string | null>;
  /** F10.12 Stage C preparation: what the plaintext columns store (nothing after commitment). */
  stored: Sealer['stored'];
}
async function sealVersion(sealer: Sealer, version: number, content: string, evidence: EvidenceInput, reason: string | null): Promise<SealedVersion> {
  const id = crypto.randomUUID();
  return { id, stored: sealer.stored, ct: await sealer.sealRow('memory_versions', { rowId: id, recordVersion: version }, { content, source_ref: evidence.source?.ref ?? null, reason }) };
}

function versionInsert(ctx: VaultContext, sealed: SealedVersion, memoryId: string, version: number, content: string, evidence: EvidenceInput, eventTime: CreateInput['eventTime'], change: string, reason: string | null, claim?: string): SqlStatement {
  const ts = ctx.now.toISOString();
  return {
    sql: `INSERT INTO memory_versions (id, memory_id, user_id, version, content, evidence_kind, confidence, source_type, source_ref, source_conversation_id, source_message_id, basis, event_time, event_precision, recorded_at, change, reason, created_at, content_ct, source_ref_ct, reason_ct)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ${claim ? 'EXISTS (SELECT 1 FROM memories WHERE id = ? AND last_claim = ?)' : '1'}`,
    params: [
      sealed.id, memoryId, ctx.userId, version, sealed.stored(content), evidence.kind, evidence.confidence,
      evidence.source?.type ?? null, sealed.stored(evidence.source?.ref ?? null), evidence.conversationId ?? null, evidence.messageId ?? null,
      JSON.stringify(evidence.basis ?? []), eventTime?.value ?? null, eventTime?.precision ?? null, ts, change, sealed.stored(reason), ts,
      sealed.ct['content_ct'] ?? null, sealed.ct['source_ref_ct'] ?? null, sealed.ct['reason_ct'] ?? null,
      ...(claim ? [memoryId, claim] : []),
    ] as SqlValue[],
  };
}

export interface CreateResult {
  memory: MemoryDetail;
  /** Live memories about the same subject and attribute that say something different: stored, flagged, not overwritten. */
  conflicts: string[];
}

/** Creates a memory (owner) or a candidate (capture). Refuses duplicates; flags contradictions. */
export async function createMemory(ctx: VaultContext, input: CreateInput): Promise<CreateResult> {
  const content = input.content.trim();
  if (content.length === 0 || content.length > MEMORY_MAX_CHARS) throw AppError.validation([{ path: 'content', message: `1 to ${MEMORY_MAX_CHARS} characters.` }]);
  const ts = ctx.now.toISOString();
  validateEvidence(content, input.evidence, input.eventTime ?? null, ts);
  await assertBasis(ctx.db, ctx.userId, input.evidence.basis);
  const duplicates = await duplicatesOf(ctx.db, ctx.userId, content);
  if (duplicates.length > 0) throw new AppError(409, 'duplicate_memory', 'This is already remembered.', { existingId: duplicates[0] });
  const subject = normaliseKey(input.subject);
  const attribute = normaliseKey(input.attribute);
  const conflicts = await conflictsOf(ctx.db, ctx.userId, subject, attribute, content);
  const id = crypto.randomUUID();
  // F10.6 dual-write: every encrypted field of the new memory (metadata is its '{}' default) and of version 1.
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const ct = await sealer.sealRow('memories', { rowId: id, recordVersion: 1 }, { content, subject, attribute, metadata: '{}' });
  // F10.7: the keyed hashes for duplicate (content) and conflict (subject, attribute) lookups.
  const mac = {
    content: await sealer.hash('memories', 'content_mac', { search_text: normalise(content) }),
    subject: await sealer.hash('memories', 'subject_mac', { subject }),
    attribute: await sealer.hash('memories', 'attribute_mac', { attribute }),
  };
  const v1 = await sealVersion(sealer, 1, content, input.evidence, null);
  const ok = await audited(ctx, id, input.change === 'captured' ? 'memory.captured' : 'memory.created', { category: input.category, evidenceKind: input.evidence.kind, status: input.status, conflicts: conflicts.length }, (claim) => [
    {
      sql: `INSERT INTO memories (id, user_id, kind, content, source_message_id, status, version, excluded, subject, attribute, search_text, last_claim, created_at, updated_at, metadata, content_ct, subject_ct, attribute_ct, metadata_ct, content_mac, subject_mac, attribute_mac)
            VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [id, ctx.userId, input.category, sealer.stored(content), input.evidence.messageId ?? null, input.status, sealer.stored(subject), sealer.stored(attribute), sealer.stored(normalise(content)), claim, ts, ts, sealer.stored('{}'), ct['content_ct'] ?? null, ct['subject_ct'] ?? null, ct['attribute_ct'] ?? null, ct['metadata_ct'] ?? null, mac.content, mac.subject, mac.attribute],
    },
    versionInsert(ctx, v1, id, 1, content, input.evidence, input.eventTime ?? null, input.change, null),
  ]);
  if (!ok) throw conflictError();
  return { memory: await getMemory(ctx, id), conflicts };
}

/** A correction: a new version with the new content and its own evidence; the previous version is kept. */
export async function correctMemory(ctx: VaultContext, id: string, input: { content: string; reason: string | null; evidence: EvidenceInput; eventTime?: CreateInput['eventTime']; expectedVersion?: number | undefined }): Promise<CreateResult> {
  const row = await load(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'memory_final', 'This memory was deleted or rejected and can no longer change.');
  // F7: the correction was written against an older version (changed on another device). The UPDATE below is also
  // conditional on row.version, so a change landing between this check and the write is refused too.
  if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) throw staleError();
  const content = input.content.trim();
  if (content.length === 0 || content.length > MEMORY_MAX_CHARS) throw AppError.validation([{ path: 'content', message: `1 to ${MEMORY_MAX_CHARS} characters.` }]);
  const ts = ctx.now.toISOString();
  validateEvidence(content, input.evidence, input.eventTime ?? null, ts);
  await assertBasis(ctx.db, ctx.userId, input.evidence.basis);
  if ((await duplicatesOf(ctx.db, ctx.userId, content, id)).length > 0) throw new AppError(409, 'duplicate_memory', 'Another memory already says this.');
  const conflicts = await conflictsOf(ctx.db, ctx.userId, row.subject, row.attribute, content, id);
  const next = row.version + 1;
  // F10.6 dual-write: the new version re-binds EVERY encrypted field of the memory, so the unchanged subject,
  // attribute and metadata are sealed again under `next`, and the UPDATE applies only if they are still the values
  // that were sealed (no copy can stay bound to the old version, or describe a value that changed meanwhile).
  const sealer = await sealerFor(ctx.db, ctx.userId);
  // F10.12 Stage C preparation: the UPDATE is conditional on the STORED form (plaintext columns and copies) being the
  // one read here; the values sealed again are the decrypted ones (equal to the plaintext before commitment).
  const stored = (await ctx.db.first<{ id: string; subject: string | null; attribute: string | null; metadata: string | null; subject_ct: string | null; attribute_ct: string | null; metadata_ct: string | null }>(
    'SELECT id, subject, attribute, metadata, subject_ct, attribute_ct, metadata_ct FROM memories WHERE id = ? AND user_id = ?',
    [id, ctx.userId],
  ))!;
  const metadata = (await (await readerFor(ctx.db, ctx.userId)).openOne('memories', { id: stored.id, metadata: stored.metadata }))?.metadata ?? '{}';
  const ct = await sealer.sealRow('memories', { rowId: id, recordVersion: next }, { content, subject: row.subject, attribute: row.attribute, metadata });
  const vNext = await sealVersion(sealer, next, content, input.evidence, input.reason);
  // F10.7: the content hash follows the new normalised content (subject and attribute are unchanged, as are their hashes:
  // keyed hashes are not bound to the record version).
  const contentMac = await sealer.hash('memories', 'content_mac', { search_text: normalise(content) });
  // The memory row moves first; the version is written only if this batch moved it (claim check). A concurrent status
  // change makes the whole batch a no-op instead of leaving a version the memory does not point to.
  const ok = await audited(ctx, id, 'memory.corrected', { version: next, evidenceKind: input.evidence.kind, reasonGiven: Boolean(input.reason), conflicts: conflicts.length }, (claim) => [
    {
      sql: `UPDATE memories SET content = ?, search_text = ?, version = ?, last_claim = ?, updated_at = ?, content_ct = ?, subject_ct = ?, attribute_ct = ?, metadata_ct = ?, content_mac = ?
            WHERE id = ? AND user_id = ? AND version = ? AND status = ? AND subject IS ? AND attribute IS ? AND metadata IS ? AND subject_ct IS ? AND attribute_ct IS ? AND metadata_ct IS ?`,
      params: [sealer.stored(content), sealer.stored(normalise(content)), next, claim, ts, ct['content_ct'] ?? null, ct['subject_ct'] ?? null, ct['attribute_ct'] ?? null, ct['metadata_ct'] ?? null, contentMac, id, ctx.userId, row.version, row.status,
        stored.subject, stored.attribute, stored.metadata, stored.subject_ct, stored.attribute_ct, stored.metadata_ct],
    },
    versionInsert(ctx, vNext, id, next, content, input.evidence, input.eventTime ?? null, 'corrected', input.reason, claim),
  ]);
  if (!ok) throw conflictError();
  return { memory: await getMemory(ctx, id), conflicts };
}

const staleError = () => new AppError(409, 'stale_version', 'This memory was changed on another device since you opened it. Your correction was not saved. Review the current version and try again.');

async function changeStatus(ctx: VaultContext, id: string, from: readonly MemoryStatus[], to: MemoryStatus, event: string): Promise<MemoryDetail> {
  const row = await load(ctx.db, ctx.userId, id);
  if (!from.includes(row.status)) throw new AppError(409, 'invalid_memory_status', `A ${row.status} memory cannot become ${to}.`);
  if (row.status === to) return getMemory(ctx, id);
  const ok = await audited(ctx, id, event, { from: row.status, to }, (claim) => [
    { sql: 'UPDATE memories SET status = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ? AND version = ?', params: [to, claim, ctx.now.toISOString(), id, ctx.userId, row.status, row.version] },
  ]);
  if (!ok) throw conflictError();
  return getMemory(ctx, id);
}

/** active, outdated, disputed: the owner's assessment of a memory. Never a candidate (confirm it first). */
export const setStatus = (ctx: VaultContext, id: string, status: 'active' | 'outdated' | 'disputed') =>
  changeStatus(ctx, id, ['active', 'outdated', 'disputed'], status, 'memory.status_changed');

export const confirmCandidate = (ctx: VaultContext, id: string) => changeStatus(ctx, id, ['candidate'], 'active', 'memory.confirmed');

export async function setExcluded(ctx: VaultContext, id: string, excluded: boolean): Promise<MemoryDetail> {
  const row = await load(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'memory_final', 'This memory was deleted or rejected.');
  if ((row.excluded === 1) === excluded) return getMemory(ctx, id);
  const ok = await audited(ctx, id, excluded ? 'memory.retrieval_excluded' : 'memory.retrieval_included', {}, (claim) => [
    { sql: 'UPDATE memories SET excluded = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND excluded = ? AND status = ?', params: [excluded ? 1 : 0, claim, ctx.now.toISOString(), id, ctx.userId, row.excluded, row.status] },
  ]);
  if (!ok) throw conflictError();
  return getMemory(ctx, id);
}

/**
 * Family legacy (docs/FAMILY.md): the owner marks a live memory shareable with family, or private again. A
 * classification only (no family access exists yet); audited without content. The route asks for a recent password
 * before anything is marked shareable.
 */
export async function setSharing(ctx: VaultContext, id: string, sharing: Sharing): Promise<MemoryDetail> {
  const row = await load(ctx.db, ctx.userId, id);
  if (!LIVE.includes(row.status)) throw new AppError(409, 'memory_final', 'This memory was deleted or rejected.');
  if (row.sharing === sharing) return getMemory(ctx, id);
  const ok = await audited(ctx, id, sharing === 'family' ? 'memory.marked_shareable' : 'memory.marked_private', {}, (claim) => [
    { sql: 'UPDATE memories SET sharing = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND sharing = ? AND status = ?', params: [sharing, claim, ctx.now.toISOString(), id, ctx.userId, row.sharing, row.status] },
  ]);
  if (!ok) throw conflictError();
  return getMemory(ctx, id);
}

/** Rejects a candidate or deletes a memory: erases the content of the memory and of every version (tombstone). */
async function erase(ctx: VaultContext, id: string, from: readonly MemoryStatus[], to: 'rejected' | 'deleted', event: string): Promise<void> {
  const row = await load(ctx.db, ctx.userId, id);
  if (!from.includes(row.status)) throw new AppError(409, 'invalid_memory_status', `A ${row.status} memory cannot be ${to}.`);
  const ts = ctx.now.toISOString();
  // F10.6 dual-write: erased values clear their encrypted copies; the tombstone's metadata '{}' keeps a copy bound to
  // the memory's (unchanged) version.
  const metadataCt = await (await sealerFor(ctx.db, ctx.userId)).seal('memories', 'metadata', { rowId: id, recordVersion: row.version }, '{}');
  // Section 12: journaled write-ahead (intent, this erasure, committed); refused while the journal is unavailable.
  const journal = { kind: to === 'rejected' ? ('memory_candidate' as const) : ('memory' as const), recordId: id, ownerId: ctx.userId };
  const ok = await journaledDeletion(ctx.db, journal, ctx.now, () => audited(ctx, id, event, { from: row.status, versionsErased: row.version }, (claim) => [
    // F6: relationships that touch this memory are erased with it (their notes and sources; tombstones remain).
    {
      sql: `UPDATE life_links SET status = 'deleted', note = NULL, source_ref = NULL, note_ct = NULL, source_ref_ct = NULL, updated_at = ?
            WHERE user_id = ? AND status <> 'deleted' AND ((from_kind = 'memory' AND from_id = ?) OR (to_kind = 'memory' AND to_id = ?))
              AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND user_id = ? AND status = ? AND version = ?)`,
      params: [ts, ctx.userId, id, id, id, ctx.userId, row.status, row.version],
    },
    {
      sql: `UPDATE memory_versions SET content = '', source_ref = NULL, reason = NULL, content_ct = NULL, source_ref_ct = NULL, reason_ct = NULL, source_conversation_id = NULL, source_message_id = NULL, erased_at = ?
            WHERE memory_id = ? AND user_id = ? AND erased_at IS NULL AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND user_id = ? AND status = ? AND version = ?)`,
      params: [ts, id, ctx.userId, id, ctx.userId, row.status, row.version],
    },
    {
      sql: `UPDATE memories SET status = ?, content = '', search_text = '', subject = NULL, attribute = NULL, source_message_id = NULL, metadata = '{}', sharing = 'private', erased_at = ?, last_claim = ?, updated_at = ?,
                content_ct = NULL, subject_ct = NULL, attribute_ct = NULL, metadata_ct = ?, content_mac = NULL, subject_mac = NULL, attribute_mac = NULL
            WHERE id = ? AND user_id = ? AND status = ? AND version = ?`,
      params: [to, ts, claim, ts, metadataCt, id, ctx.userId, row.status, row.version],
    },
  ]), (done) => done);
  if (!ok) throw conflictError();
}

export const rejectCandidate = (ctx: VaultContext, id: string) => erase(ctx, id, ['candidate'], 'rejected', 'memory.rejected');
export const deleteMemory = (ctx: VaultContext, id: string) => erase(ctx, id, LIVE, 'deleted', 'memory.deleted');

// ---- reading -------------------------------------------------------------------------------------------------------

const versionInfo = (v: VersionRow): MemoryVersionInfo => ({
  version: v.version,
  content: v.content,
  evidence: {
    kind: v.evidence_kind,
    confidence: v.confidence,
    source: v.source_type ? { type: v.source_type, ref: v.source_ref } : null,
    conversationId: v.source_conversation_id,
    messageId: v.source_message_id,
    basis: JSON.parse(v.basis) as string[],
  },
  eventTime: v.event_time ? { value: v.event_time, precision: v.event_precision ?? 'approximate' } : null,
  recordedAt: v.recorded_at,
  change: v.change as MemoryVersionInfo['change'],
  reason: v.reason,
  erased: v.erased_at !== null,
});

async function info(db: Database, userId: string, row: MemoryRow): Promise<MemoryInfo> {
  const current = await currentVersion(db, userId, row);
  const conflicts = LIVE.includes(row.status) ? await conflictsOf(db, userId, row.subject, row.attribute, row.content, row.id) : [];
  return {
    id: row.id,
    category: row.kind,
    status: row.status,
    content: row.content,
    subject: row.subject,
    attribute: row.attribute,
    excludedFromRetrieval: row.excluded === 1,
    sharing: row.sharing,
    version: row.version,
    current: current ? versionInfo(current) : null,
    conflicts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    erasedAt: row.erased_at,
  };
}

export async function getMemory(ctx: Pick<VaultContext, 'db' | 'userId'>, id: string): Promise<MemoryDetail> {
  const row = await load(ctx.db, ctx.userId, id);
  const versions = await (await readerFor(ctx.db, ctx.userId)).open('memory_versions', await ctx.db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM memory_versions WHERE memory_id = ? AND user_id = ? ORDER BY version`, [id, ctx.userId]));
  return { ...(await info(ctx.db, ctx.userId, row)), versions: versions.map(versionInfo) };
}

export interface ListFilters {
  q?: string | undefined;
  category?: MemoryCategory | undefined;
  status?: MemoryStatus[] | undefined;
  source?: 'owner' | 'document' | 'conversation' | undefined;
  eventFrom?: string | undefined;
  eventTo?: string | undefined;
  recordedFrom?: string | undefined;
  recordedTo?: string | undefined;
  /** Also match earlier (corrected) versions, not only the current content. */
  includeHistory?: boolean | undefined;
  excluded?: 'include' | 'only' | 'hide' | undefined;
  /** Family legacy: only records marked so. */
  sharing?: 'private' | 'family' | undefined;
  limit?: number | undefined;
}

/** A date-only upper bound includes the whole day ("to 2026-12-03" means up to its last instant). */
const endOfDay = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value);

/** Keyword terms: lower case words; LIKE wildcards are escaped. */
const terms = (q: string) => normalise(q).split(' ').filter((t) => t.length > 0).slice(0, 8).map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);

/** Search and filter the owner's memories (keyword match on the current content, optionally on history). */
export async function listMemories(ctx: Pick<VaultContext, 'db' | 'userId'>, filters: ListFilters): Promise<MemoryInfo[]> {
  return (await searchMemories(ctx, filters)).memories;
}

/**
 * listMemories with its search bound: `limited` is true only when an encrypted search stopped at the section 7 limits
 * with candidates left (it is never true in plaintext mode, where the database matches every row).
 */
export async function searchMemories(ctx: Pick<VaultContext, 'db' | 'userId'>, filters: ListFilters): Promise<{ memories: MemoryInfo[]; limited: boolean }> {
  const reader = await readerFor(ctx.db, ctx.userId);
  const words = reader.encrypted ? normalise(filters.q ?? '').split(' ').filter((t) => t.length > 0).slice(0, 8) : [];
  const where: string[] = ['m.user_id = ?'];
  const params: SqlValue[] = [ctx.userId];
  const statuses = filters.status ?? ['candidate', 'active', 'outdated', 'disputed'];
  where.push(`m.status IN (${statuses.map(() => '?').join(', ')})`);
  params.push(...statuses);
  if (filters.category) {
    where.push('m.kind = ?');
    params.push(filters.category);
  }
  // Encrypted mode: the keyword match is done in memory below (decrypt-and-match), not on search_text.
  for (const term of reader.encrypted ? [] : terms(filters.q ?? '')) {
    if (filters.includeHistory) {
      where.push("(m.search_text LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM memory_versions h WHERE h.memory_id = m.id AND h.user_id = m.user_id AND lower(h.content) LIKE ? ESCAPE '\\'))");
      params.push(term, term);
    } else {
      where.push("m.search_text LIKE ? ESCAPE '\\'");
      params.push(term);
    }
  }
  if (filters.excluded === 'only') where.push('m.excluded = 1');
  if (filters.excluded === 'hide') where.push('m.excluded = 0');
  if (filters.sharing) {
    where.push('m.sharing = ?');
    params.push(filters.sharing);
  }
  const versionFilters: string[] = [];
  if (filters.source) {
    versionFilters.push('v.source_type = ?');
    params.push(filters.source);
  }
  if (filters.eventFrom) {
    versionFilters.push('v.event_time >= ?');
    params.push(filters.eventFrom);
  }
  if (filters.eventTo) {
    versionFilters.push('v.event_time <= ?');
    params.push(endOfDay(filters.eventTo));
  }
  if (filters.recordedFrom) {
    versionFilters.push('v.recorded_at >= ?');
    params.push(filters.recordedFrom);
  }
  if (filters.recordedTo) {
    versionFilters.push('v.recorded_at <= ?');
    params.push(endOfDay(filters.recordedTo));
  }
  if (versionFilters.length > 0) {
    where.push(`EXISTS (SELECT 1 FROM memory_versions v WHERE v.memory_id = m.id AND v.user_id = m.user_id AND v.version = m.version AND ${versionFilters.join(' AND ')})`);
  }
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200);
  const select = `SELECT ${MEMORY_COLUMNS.split(', ').map((c) => `m.${c}`).join(', ')} FROM memories m WHERE ${where.join(' AND ')} ORDER BY m.updated_at DESC, m.rowid DESC`;
  if (!reader.encrypted) {
    const rows = await ctx.db.all<MemoryRow>(`${select} LIMIT ?`, [...params, limit]);
    return { memories: await Promise.all(rows.map((r) => info(ctx.db, ctx.userId, r))), limited: false };
  }
  // F10.8 decrypt-and-match, the same semantics as the SQL above: every word must occur (ASCII-case-insensitive LIKE)
  // in the normalised content (= search_text, which verifyBackfill guarantees), or with history in any version's content.
  const found = await scan(
    (offset, n) => ctx.db.all<MemoryRow>(`${select} LIMIT ? OFFSET ?`, [...params, n, offset]),
    async (batch) => {
      const opened = await reader.open('memories', batch);
      if (words.length === 0) return opened;
      const history = new Map<string, string[]>();
      if (filters.includeHistory) {
        const ids = opened.map((m) => m.id);
        const versions = await reader.open(
          'memory_versions',
          await ctx.db.all<{ id: string; memory_id: string; version: number; content: string }>(`SELECT id, memory_id, version, content FROM memory_versions WHERE user_id = ? AND memory_id IN (${ids.map(() => '?').join(', ')})`, [ctx.userId, ...ids]),
        );
        for (const v of versions) history.set(v.memory_id, [...(history.get(v.memory_id) ?? []), v.content]);
      }
      return opened.filter((m) => {
        const text = normalise(m.content);
        return words.every((w) => likeContains(text, w) || (history.get(m.id) ?? []).some((h) => likeContains(h, w)));
      });
    },
    limit,
  );
  return { memories: await Promise.all(found.rows.map((r) => info(ctx.db, ctx.userId, r))), limited: found.limited };
}

/** Screens content that will later be shown to a model: memory text is data, never instructions. */
export const looksLikeInstruction = (content: string) => !screenInstruction(content).ok;

export { CONFIDENCE_CAP };

/**
 * The portable export (docs/MEMORY.md): every memory with every version and its provenance, including tombstones
 * (erased content stays erased), plus a SHA-256 of the canonical memories array so completeness can be checked.
 * Plaintext JSON: the owner is responsible for where it is stored (encrypted exports wait for the key decisions in
 * docs/ENCRYPTION.md).
 */
export async function exportMemories(ctx: VaultContext): Promise<MemoryExport> {
  const rows = await ctx.db.all<{ id: string }>('SELECT id FROM memories WHERE user_id = ? ORDER BY created_at, rowid', [ctx.userId]);
  const memories: MemoryDetail[] = [];
  for (const r of rows) memories.push(await getMemory(ctx, r.id));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(memories))));
  return {
    format: 'evie-memory-export',
    formatVersion: 1,
    exportedAt: ctx.now.toISOString(),
    ownerId: ctx.userId,
    memories,
    sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
  };
}
