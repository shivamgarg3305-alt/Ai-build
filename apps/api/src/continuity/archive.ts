// Reliability and continuity (EVIE Main Plan, R4/F11; docs/ARCHIVE.md): the whole-archive export and its import onto a
// new host.
//
// exportArchive   one evie-archive v1 document: the memory export and the life export (unchanged, each with its own
//                 checksum), every conversation with its messages in sequence order, and the standing preferences.
//                 It is sealed with the owner's export passphrase by the existing envelope (crypto/export-envelope.ts),
//                 so it opens anywhere with that passphrase alone (docs/ARCHIVE.md shows how, without EVIE).
//
// importArchive   restores such an archive into a NEW installation (an owner registered, nothing in the archive tables
//                 yet). It never bypasses a database rule: every record is replayed through exactly the transitions the
//                 application itself uses (a memory is inserted at version 1, then moved forward one version at a time,
//                 then given its final status; a life record likewise; a link is inserted active, then superseded or
//                 marked), with dual-write copies and keyed hashes under the NEW host's keys. Ids, versions, dates,
//                 provenance, sharing and history are kept. Everything is ONE atomic batch with its audit entry: an
//                 interrupted or refused import leaves the database exactly as it was.
//
// R6: the owner's reminders (every version, with the current delivery) are exported and imported too; an import never
// restores a reminder this host's deletion journal records as erased, and never sends one already sent on the old host.
//
// Not imported, by design: deleted or rejected records (their content was erased; tombstones carry nothing to restore),
// and everything that belongs to a host rather than to the archive: the owner account and password, sessions, devices,
// recovery codes, keys, audit history, family accounts, integrations, actions and settings.
import type { EvieArchive, LifeEntityDetail, LifeLinkInfo, MemoryDetail } from '@assistant/shared';
import { evieArchiveSchema } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { sealerFor, type Sealer } from '../crypto/dual-write';
import { readerFor } from '../crypto/encrypted-read';
import { checksummed } from '../crypto/export-envelope';
import { lifeSearchText, normalise } from '../crypto/search-text';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { SessionKey } from '../env';
import { exportLife } from '../life/graph';
import { exportMemories } from '../memory/vault';
import { exportLibrary, importLibraryStatements, type ArchivedLibraryItem } from '../library/library';
import { exportGoalReviews, importGoalReviewStatements } from '../life/goals';
import type { ArchivedGoalReview, ArchivedReminder } from '@assistant/shared';
import { journalOf } from '../journal/deletion-journal';
import { exportReminders, importReminderStatements, ReminderArchiveError } from '../notifications/reminders';

export interface ArchiveContext {
  db: Database;
  userId: string;
  auditKeys: readonly SessionKey[];
  now: Date;
}

export type ArchiveImportErrorCode = 'no_owner' | 'target_not_empty' | 'invalid_archive' | 'checksum_mismatch' | 'unsupported_record';
export class ArchiveImportError extends Error {
  constructor(readonly code: ArchiveImportErrorCode, readonly detail?: string) {
    super(`archive import refused: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'ArchiveImportError';
  }
}

const encoder = new TextEncoder();
const sha256Hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

const parseMetadata = (raw: string | null): Record<string, unknown> => {
  try {
    const v = JSON.parse(raw ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** The owner's whole archive as one document (decrypted through the encrypted reader, like every owner view). */
export async function exportArchive(ctx: ArchiveContext): Promise<EvieArchive> {
  const memory = await exportMemories(ctx);
  const life = await exportLife(ctx);
  const reader = await readerFor(ctx.db, ctx.userId);
  const convs = await reader.open('conversations', await ctx.db.all<{ id: string; title: string | null; created_at: string; updated_at: string; archived_at: string | null }>(
    'SELECT id, title, created_at, updated_at, archived_at FROM conversations WHERE user_id = ? ORDER BY created_at, rowid',
    [ctx.userId],
  ));
  const conversations: EvieArchive['conversations'] = [];
  for (const c of convs) {
    const messages = await reader.open('messages', await ctx.db.all<{ id: string; seq: number; role: 'user' | 'assistant' | 'system' | 'tool'; content: string; metadata: string; created_at: string }>(
      'SELECT id, seq, role, content, metadata, created_at FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY seq',
      [c.id, ctx.userId],
    ));
    conversations.push({
      id: c.id,
      title: c.title,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      archivedAt: c.archived_at,
      messages: messages.map((m) => ({ id: m.id, seq: m.seq, role: m.role, content: m.content, metadata: parseMetadata(m.metadata), createdAt: m.created_at })),
    });
  }
  const preferences = (await reader.open('user_preferences', await ctx.db.all<{ id: string; text: string; created_at: string }>(
    'SELECT id, text, created_at FROM user_preferences WHERE user_id = ? ORDER BY created_at, id',
    [ctx.userId],
  ))).map((p) => ({ id: p.id, text: p.text, createdAt: p.created_at }));
  const library = await exportLibrary(ctx);
  // Principle 16: recorded goal reviews (present only when there are some, so earlier archives stay byte-identical).
  const goalReviews = await exportGoalReviews(ctx);
  // R6: the owner's reminders with every version (present only when there are some; erased ones never).
  const reminders = await exportReminders(ctx);
  const body = {
    format: 'evie-archive' as const, formatVersion: 1 as const, exportedAt: ctx.now.toISOString(), ownerId: ctx.userId, memory, life, conversations, preferences, library,
    ...(goalReviews.length > 0 ? { goalReviews } : {}),
    ...(reminders.length > 0 ? { reminders } : {}),
  };
  return { ...body, sha256: await sha256Hex(checksummed('evie-archive', body)) };
}

export interface ImportReport {
  memories: number;
  memoryVersions: number;
  lifeRecords: number;
  lifeVersions: number;
  links: number;
  conversations: number;
  messages: number;
  preferences: number;
  libraryItems: number;
  reminders: number;
  /**
   * Not imported (tombstones carry no content), supersession links to a record that was not imported, and (R6)
   * reminders that THIS host's deletion journal records as erased (an archive made before the erasure still holds them).
   */
  skipped: { deletedMemories: number; deletedLifeRecords: number; deletedLinks: number; linksWithoutEnds: number; supersedesTrimmed: number; erasedReminders: number };
}

const MEMORY_LIVE = new Set(['candidate', 'active', 'outdated', 'disputed']);
const LIFE_LIVE = new Set(['active', 'outdated', 'disputed']);

/** Structure and checksums of an opened archive (also called on a plaintext archive, which has no envelope). */
export async function checkArchive(raw: unknown): Promise<EvieArchive> {
  const parsed = evieArchiveSchema.safeParse(raw);
  if (!parsed.success) throw new ArchiveImportError('invalid_archive');
  // The checksums cover the file EXACTLY as written (key order included), so they are computed on the input itself,
  // never on the parsed copy (parsing may reorder or drop keys).
  const r = raw as { memory: { memories: unknown; sha256: string }; life: { entities: unknown; links: unknown; sha256: string }; sha256: string };
  if ((await sha256Hex(JSON.stringify(r.memory.memories))) !== r.memory.sha256) throw new ArchiveImportError('checksum_mismatch', 'memory');
  if ((await sha256Hex(JSON.stringify({ entities: r.life.entities, links: r.life.links }))) !== r.life.sha256) throw new ArchiveImportError('checksum_mismatch', 'life');
  if ((await sha256Hex(checksummed('evie-archive', raw as Record<string, unknown>))) !== r.sha256) throw new ArchiveImportError('checksum_mismatch', 'archive');
  return parsed.data;
}

const contiguous = (versions: { version: number }[], last: number) => versions.length === last && versions.every((v, i) => v.version === i + 1);

/**
 * Imports an archive into this (new) installation for its bound owner. Refuses unless the owner exists and the
 * archive tables are empty for them. One atomic batch, audited as `archive.imported` with counts only.
 */
export async function importArchive(ctx: ArchiveContext, input: unknown): Promise<ImportReport> {
  const a = await checkArchive(input);
  const bound = await ctx.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
  if (!bound || bound.user_id !== ctx.userId) throw new ArchiveImportError('no_owner');
  const existing = await ctx.db.first<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM memories WHERE user_id = ?1) + (SELECT COUNT(*) FROM life_entities WHERE user_id = ?1) + (SELECT COUNT(*) FROM life_links WHERE user_id = ?1)
          + (SELECT COUNT(*) FROM conversations WHERE user_id = ?1) + (SELECT COUNT(*) FROM user_preferences WHERE user_id = ?1) + (SELECT COUNT(*) FROM library_items WHERE user_id = ?1)
          + (SELECT COUNT(*) FROM owner_reminders WHERE user_id = ?1) AS n`,
    [ctx.userId],
  );
  if ((existing?.n ?? 0) > 0) throw new ArchiveImportError('target_not_empty');

  const sealer = await sealerFor(ctx.db, ctx.userId);
  const uid = ctx.userId;
  const s: SqlStatement[] = [];
  const report: ImportReport = {
    memories: 0, memoryVersions: 0, lifeRecords: 0, lifeVersions: 0, links: 0, conversations: 0, messages: 0, preferences: 0, libraryItems: 0, reminders: 0,
    skipped: { deletedMemories: 0, deletedLifeRecords: 0, deletedLinks: 0, linksWithoutEnds: 0, supersedesTrimmed: 0, erasedReminders: 0 },
  };

  // 1. Conversations and their messages, in sequence order (the database requires exactly the next number).
  const messageIds = new Set<string>();
  const conversationIds = new Set<string>();
  for (const c of a.conversations) {
    const messages = [...c.messages].sort((x, y) => x.seq - y.seq);
    if (!messages.every((m, i) => m.seq === i + 1)) throw new ArchiveImportError('unsupported_record', `conversation ${c.id}: message sequence`);
    s.push({
      sql: 'INSERT INTO conversations (id, user_id, title, created_at, updated_at, archived_at, title_ct) VALUES (?, ?, ?, ?, ?, ?, ?)',
      params: [c.id, uid, sealer.stored(c.title), c.createdAt, c.updatedAt, c.archivedAt, await sealer.seal('conversations', 'title', { rowId: c.id }, c.title)],
    });
    for (const m of messages) {
      s.push({
        sql: 'INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at, seq, content_ct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        params: [m.id, c.id, uid, m.role, sealer.stored(m.content), JSON.stringify(m.metadata), m.createdAt, m.seq, await sealer.seal('messages', 'content', { rowId: m.id }, m.content)],
      });
      messageIds.add(m.id);
    }
    conversationIds.add(c.id);
    report.conversations++;
    report.messages += messages.length;
  }

  // 2. Standing preferences.
  for (const p of a.preferences) {
    s.push({ sql: 'INSERT INTO user_preferences (id, user_id, text, created_at, text_ct) VALUES (?, ?, ?, ?, ?)', params: [p.id, uid, sealer.stored(p.text), p.createdAt, await sealer.seal('user_preferences', 'text', { rowId: p.id }, p.text)] });
    report.preferences++;
  }

  // 3. Memories: version 1, then each later version, then the final status, exclusion and sharing.
  const liveMemories = new Map<string, string>(); // id -> status
  for (const m of a.memory.memories) {
    if (!MEMORY_LIVE.has(m.status)) {
      report.skipped.deletedMemories++;
      continue;
    }
    await memoryStatements(s, sealer, uid, m, messageIds, conversationIds);
    liveMemories.set(m.id, m.status);
    report.memories++;
    report.memoryVersions += m.versions.length;
  }

  // 4. Life records likewise.
  const liveEntities = new Set<string>();
  for (const e of a.life.entities) {
    if (!LIFE_LIVE.has(e.status)) {
      report.skipped.deletedLifeRecords++;
      continue;
    }
    await entityStatements(s, sealer, uid, e);
    liveEntities.add(e.id);
    report.lifeRecords++;
    report.lifeVersions += e.versions.length;
  }

  // 5. Links (in creation order, so a superseded link always precedes the one that superseded it).
  const imported = new Set<string>();
  const linkable = (end: { kind: 'entity' | 'memory'; id: string }) =>
    end.kind === 'entity' ? liveEntities.has(end.id) : ['active', 'outdated', 'disputed'].includes(liveMemories.get(end.id) ?? '');
  for (const l of a.life.links) {
    if (l.status === 'deleted') {
      report.skipped.deletedLinks++;
      continue;
    }
    if (!linkable(l.from) || !linkable(l.to)) {
      report.skipped.linksWithoutEnds++;
      continue;
    }
    let supersedes = l.supersedes;
    if (supersedes && !imported.has(supersedes)) {
      supersedes = null;
      report.skipped.supersedesTrimmed++;
    }
    await linkStatements(s, sealer, uid, l, supersedes);
    imported.add(l.id);
    report.links++;
  }

  // 5b. F6: the knowledge library (every version, the original first).
  try {
    s.push(...(await importLibraryStatements(ctx.db, uid, (a.library ?? []) as ArchivedLibraryItem[])));
  } catch (error) {
    throw new ArchiveImportError('unsupported_record', error instanceof Error ? error.message : 'library');
  }
  report.libraryItems = (a.library ?? []).length;
  // 5c. Principle 16: recorded goal reviews.
  s.push(...(await importGoalReviewStatements(ctx.db, uid, (a.goalReviews ?? []) as ArchivedGoalReview[])));
  // 5d. R6: owner reminders. One erased on this host (its deletion journal says so) is never brought back.
  const erased = new Set(((await journalOf(ctx.db)?.verifiedPrefix())?.entries ?? []).filter((e) => e.kind === 'reminder').map((e) => e.record_id));
  const reminders = ((a.reminders ?? []) as ArchivedReminder[]).filter((r) => !erased.has(r.id));
  report.skipped.erasedReminders = (a.reminders ?? []).length - reminders.length;
  try {
    s.push(...(await importReminderStatements(ctx.db, uid, reminders, ctx.now)));
  } catch (error) {
    if (error instanceof ReminderArchiveError) throw new ArchiveImportError('unsupported_record', error.message);
    throw error;
  }
  report.reminders = reminders.length;

  // 6. One atomic batch with its audit entry (counts only: no content, no content hash).
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const audit = await link.insert({ userId: uid, event: 'archive.imported', metadata: { formatVersion: 1, ...report } }, ctx.now);
    return { statements: [...s, audit.statement], result: undefined };
  });
  return report;
}

async function memoryStatements(s: SqlStatement[], sealer: Sealer, uid: string, m: MemoryDetail, messageIds: Set<string>, conversationIds: Set<string>): Promise<void> {
  const versions = [...m.versions].sort((x, y) => x.version - y.version);
  if (!contiguous(versions, m.version) || versions.some((v) => v.erased)) throw new ArchiveImportError('unsupported_record', `memory ${m.id}: versions`);
  const ref = (v: MemoryDetail['versions'][number]) => ({
    message: v.evidence.messageId && messageIds.has(v.evidence.messageId) ? v.evidence.messageId : null,
    conversation: v.evidence.conversationId && conversationIds.has(v.evidence.conversationId) ? v.evidence.conversationId : null,
  });
  const claim = crypto.randomUUID();
  for (const v of versions) {
    const k = v.version;
    const ct = await sealer.sealRow('memories', { rowId: m.id, recordVersion: k }, { content: v.content, subject: m.subject, attribute: m.attribute, metadata: '{}' });
    const contentMac = await sealer.hash('memories', 'content_mac', { search_text: normalise(v.content) });
    if (k === 1) {
      s.push({
        sql: `INSERT INTO memories (id, user_id, kind, content, source_message_id, status, version, excluded, subject, attribute, search_text, last_claim, created_at, updated_at, metadata, content_ct, subject_ct, attribute_ct, metadata_ct, content_mac, subject_mac, attribute_mac)
              VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [m.id, uid, m.category, sealer.stored(v.content), ref(v).message, m.status === 'candidate' ? 'candidate' : 'active', sealer.stored(m.subject), sealer.stored(m.attribute), sealer.stored(normalise(v.content)), claim, m.createdAt, m.updatedAt, sealer.stored('{}'),
          ct['content_ct'] ?? null, ct['subject_ct'] ?? null, ct['attribute_ct'] ?? null, ct['metadata_ct'] ?? null, contentMac,
          await sealer.hash('memories', 'subject_mac', { subject: m.subject }), await sealer.hash('memories', 'attribute_mac', { attribute: m.attribute })],
      });
    } else {
      s.push({
        sql: 'UPDATE memories SET content = ?, search_text = ?, version = ?, content_ct = ?, subject_ct = ?, attribute_ct = ?, metadata_ct = ?, content_mac = ? WHERE id = ? AND user_id = ? AND version = ?',
        params: [sealer.stored(v.content), sealer.stored(normalise(v.content)), k, ct['content_ct'] ?? null, ct['subject_ct'] ?? null, ct['attribute_ct'] ?? null, ct['metadata_ct'] ?? null, contentMac, m.id, uid, k - 1],
      });
    }
    const vid = crypto.randomUUID();
    const vct = await sealer.sealRow('memory_versions', { rowId: vid, recordVersion: k }, { content: v.content, source_ref: v.evidence.source?.ref ?? null, reason: v.reason });
    s.push({
      sql: `INSERT INTO memory_versions (id, memory_id, user_id, version, content, evidence_kind, confidence, source_type, source_ref, source_conversation_id, source_message_id, basis, event_time, event_precision, recorded_at, change, reason, created_at, content_ct, source_ref_ct, reason_ct)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [vid, m.id, uid, k, sealer.stored(v.content), v.evidence.kind, v.evidence.confidence, v.evidence.source?.type ?? null, sealer.stored(v.evidence.source?.ref ?? null), ref(v).conversation, ref(v).message,
        JSON.stringify(v.evidence.basis), v.eventTime?.value ?? null, v.eventTime?.precision ?? null, v.recordedAt, v.change, sealer.stored(v.reason), v.recordedAt,
        vct['content_ct'] ?? null, vct['source_ref_ct'] ?? null, vct['reason_ct'] ?? null] as SqlValue[],
    });
  }
  s.push({
    sql: 'UPDATE memories SET status = ?, excluded = ?, sharing = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    params: [m.status, m.excludedFromRetrieval ? 1 : 0, m.sharing, m.updatedAt, m.id, uid],
  });
}

async function entityStatements(s: SqlStatement[], sealer: Sealer, uid: string, e: LifeEntityDetail): Promise<void> {
  const versions = [...e.versions].sort((x, y) => x.version - y.version);
  if (!contiguous(versions, e.version) || versions.some((v) => v.erased)) throw new ArchiveImportError('unsupported_record', `life record ${e.id}: versions`);
  const claim = crypto.randomUUID();
  for (const v of versions) {
    const k = v.version;
    const titleCt = await sealer.seal('life_entities', 'title', { rowId: e.id, recordVersion: k }, v.title);
    const search = sealer.stored(lifeSearchText(v.title, v.details));
    if (k === 1) {
      s.push({
        sql: "INSERT INTO life_entities (id, user_id, type, title, search_text, status, version, excluded, last_claim, created_at, updated_at, title_ct) VALUES (?, ?, ?, ?, ?, 'active', 1, 0, ?, ?, ?, ?)",
        params: [e.id, uid, e.type, sealer.stored(v.title), search, claim, e.createdAt, e.updatedAt, titleCt],
      });
    } else {
      s.push({ sql: 'UPDATE life_entities SET title = ?, title_ct = ?, search_text = ?, version = ? WHERE id = ? AND user_id = ? AND version = ?', params: [sealer.stored(v.title), titleCt, search, k, e.id, uid, k - 1] });
    }
    const vid = crypto.randomUUID();
    const details = JSON.stringify(v.details);
    const vct = await sealer.sealRow('life_entity_versions', { rowId: vid, recordVersion: k }, { title: v.title, details, note: v.note, source_ref: v.evidence.source?.ref ?? null });
    s.push({
      sql: `INSERT INTO life_entity_versions (id, entity_id, user_id, version, title, details, note, evidence_kind, confidence, source_type, source_ref, basis, effective_time, effective_precision, end_time, recorded_at, change, created_at, title_ct, details_ct, note_ct, source_ref_ct)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [vid, e.id, uid, k, sealer.stored(v.title), sealer.stored(details), sealer.stored(v.note), v.evidence.kind, v.evidence.confidence, v.evidence.source?.type ?? null, sealer.stored(v.evidence.source?.ref ?? null),
        JSON.stringify(v.evidence.basis), v.effectiveTime?.value ?? null, v.effectiveTime?.precision ?? null, v.effectiveTime?.end ?? null, v.recordedAt, v.change, v.recordedAt,
        vct['title_ct'] ?? null, vct['details_ct'] ?? null, vct['note_ct'] ?? null, vct['source_ref_ct'] ?? null] as SqlValue[],
    });
  }
  s.push({ sql: 'UPDATE life_entities SET status = ?, excluded = ?, sharing = ?, updated_at = ? WHERE id = ? AND user_id = ?', params: [e.status, e.excludedFromRetrieval ? 1 : 0, e.sharing, e.updatedAt, e.id, uid] });
}

async function linkStatements(s: SqlStatement[], sealer: Sealer, uid: string, l: LifeLinkInfo, supersedes: string | null): Promise<void> {
  const ct = await sealer.sealRow('life_links', { rowId: l.id }, { note: l.note, source_ref: l.evidence.source?.ref ?? null });
  s.push({
    sql: `INSERT INTO life_links (id, user_id, from_kind, from_id, to_kind, to_id, relation, status, evidence_kind, confidence, source_type, source_ref, note, basis, supersedes, last_claim, created_at, updated_at, note_ct, source_ref_ct)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [l.id, uid, l.from.kind, l.from.id, l.to.kind, l.to.id, l.relation, l.evidence.kind, l.evidence.confidence, l.evidence.source?.type ?? null, sealer.stored(l.evidence.source?.ref ?? null), sealer.stored(l.note),
      JSON.stringify(l.evidence.basis), supersedes, crypto.randomUUID(), l.createdAt, l.updatedAt, ct['note_ct'] ?? null, ct['source_ref_ct'] ?? null],
  });
  if (l.status !== 'active') s.push({ sql: 'UPDATE life_links SET status = ? WHERE id = ? AND user_id = ?', params: [l.status, l.id, uid] });
}
