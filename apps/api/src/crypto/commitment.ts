// F10.12 Stage C preparation part 2 (owner decision 2): the commitment state, established from TWO independently
// authenticated records, and fail closed whenever they do not agree. docs/ENCRYPTION.md, "Stage C preparation part 2".
//
//   primary database   the encryption_commitment row (migration 0024) and, for every marker generation, an audit entry
//                      'encryption.commitment_marker' (authenticated by the audit chain, AUDIT_KEYS) naming the journal
//                      entry (seq and mac) it records
//   deletion journal   one format-3 marker per generation (authenticated by the journal chain, DELETION_JOURNAL_KEYS;
//                      journal migration 0003 makes generations 1, 2, ... strictly in order, one commitment, one owner)
//
// Write-ahead (for the later, separately approved commitment stage): the journal marker FIRST, naming the primary audit
// head it is written against; then, in one audited primary batch, the commitment row (generation 1) and the audit entry
// recording the marker. An interruption between the two leaves a PENDING marker, recognisable because the primary audit
// head is still exactly the one the marker names; anything else is a database that is behind the journal.
//
// F10.12 Stage C part 4: the two halves of a marker write (writeJournalMarker, recordMarkerInDatabase) live here; the ONLY
// caller in the application is the owner-approved commitment command (crypto/commit.ts), under the maintenance lock.
import { withAuditChain } from '../auth/audit';
import type { Database } from '../db/types';
import type { SessionKey } from '../env';
import { isCommitmentMarker, type DeletionJournal, type JournalEntry } from '../journal/deletion-journal';

export const COMMITMENT_MARKER_EVENT = 'encryption.commitment_marker';

export type CommitmentCode =
  | 'commitment_evidence_invalid' // a record that cannot be read as commitment evidence (malformed, out of order, wrong owner)
  | 'commitment_evidence_incomplete' // a commitment row without its recorded marker, or the reverse
  | 'commitment_evidence_mismatch' // both sides hold a generation, but not the same one (identity, event, seq or mac)
  | 'commitment_marker_missing' // the database records more generations than the journal holds (a stale or replaced journal)
  | 'commitment_marker_pending' // the journal holds the next generation, written against this exact database: interrupted
  | 'commitment_database_behind'; // the journal holds generations this database does not: a database-only rollback

export interface CommitmentMarkerBody {
  v: 1;
  /** 'committed' for generation 1; later generations name later commitment events. */
  event: string;
  generation: number;
  commitmentId: string;
  ownerId: string;
  committedAt: string;
  dkVersion: string | null;
  /** The primary audit-chain head the marker was written against (before the primary records it). */
  database: { auditSeq: number; auditMac: string };
}

/** The commitment identity: bound to the owner, the commit time and the data-key version of the commitment row. */
export async function commitmentIdOf(ownerId: string, committedAt: string, dkVersion: string | null): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['evie.encryption-commitment.v1', ownerId, committedAt, dkVersion ?? ''])));
  return `ec1:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** The marker text (fixed key order). For the later commitment stage and synthetic tests only. */
export const markerText = (b: CommitmentMarkerBody) =>
  JSON.stringify({ v: 1, event: b.event, generation: b.generation, commitmentId: b.commitmentId, ownerId: b.ownerId, committedAt: b.committedAt, dkVersion: b.dkVersion, database: { auditSeq: b.database.auditSeq, auditMac: b.database.auditMac } });

export interface DatabaseRecord {
  generation: number;
  event: string;
  commitmentId: string;
  journalSeq: number;
  journalMac: string;
}
export interface DatabaseCommitmentEvidence {
  /** The encryption_commitment row exists. */
  committed: boolean;
  committedAt: string | null;
  dkVersion: string | null;
  ownerId: string | null;
  /** The identity derived from the row (null without a row). */
  commitmentId: string | null;
  /** The recorded markers, in audit-chain order. */
  records: DatabaseRecord[];
  head: { seq: number; mac: string } | null;
  invalid: boolean;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** The primary database's side. A database from before migration 0024 has no commitment table: never committed. */
export async function databaseCommitmentEvidence(db: Database): Promise<DatabaseCommitmentEvidence> {
  const hasTable = (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'encryption_commitment'"))?.n === 1;
  const row = hasTable ? await db.first<{ committed_at: string; dk_version: string | null }>('SELECT committed_at, dk_version FROM encryption_commitment WHERE id = 1') : null;
  const owner = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1').catch(() => null);
  const head = await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1').catch(() => null);
  let invalid = false;
  // (A database without the commitment table predates the audit chain's commitment records too; one with it must read.)
  const rows = await db.all<{ entity_id: string | null; metadata: string }>('SELECT entity_id, metadata FROM audit_logs WHERE event = ? ORDER BY chain_seq', [COMMITMENT_MARKER_EVENT]).catch(() => {
    if (hasTable) invalid = true;
    return [];
  });
  const records: DatabaseRecord[] = [];
  for (const r of rows) {
    let m: Record<string, unknown> | null = null;
    try {
      m = JSON.parse(r.metadata) as Record<string, unknown>;
    } catch {
      m = null;
    }
    if (!m || !isInt(m['generation']) || typeof m['event'] !== 'string' || !isInt(m['journalSeq']) || !isHex64(m['journalMac']) || typeof r.entity_id !== 'string') {
      invalid = true;
      continue;
    }
    records.push({ generation: m['generation'], event: m['event'], commitmentId: r.entity_id, journalSeq: m['journalSeq'], journalMac: m['journalMac'] });
  }
  return {
    committed: row !== null,
    committedAt: row?.committed_at ?? null,
    dkVersion: row?.dk_version ?? null,
    ownerId: owner?.user_id ?? null,
    commitmentId: row && owner ? await commitmentIdOf(owner.user_id, row.committed_at, row.dk_version) : null,
    records,
    head: head ? { seq: head.seq, mac: head.mac } : null,
    invalid,
  };
}

export interface JournalMarker {
  seq: number;
  mac: string;
  generation: number;
  commitmentId: string;
  ownerId: string;
  body: CommitmentMarkerBody;
}
export interface JournalCommitmentEvidence {
  markers: JournalMarker[];
  invalid: boolean;
}

/**
 * The journal's side, from its entries (whose macs and chain the caller has verified, or will: journal.verify()). Every
 * marker must be a well-formed format-3 entry whose body names its own generation, identity and owner; generations
 * 1, 2, ... in journal order, one identity, one owner.
 */
export function journalCommitmentEvidence(entries: readonly JournalEntry[]): JournalCommitmentEvidence {
  const markers: JournalMarker[] = [];
  let invalid = false;
  for (const e of entries.filter(isCommitmentMarker).sort((a, b) => a.seq - b.seq)) {
    let body: CommitmentMarkerBody | null = null;
    try {
      body = JSON.parse(e.marker ?? '') as CommitmentMarkerBody;
    } catch {
      body = null;
    }
    const ok =
      e.format === 3 && e.kind === 'encryption_commitment' && e.phase === 'marker' && isInt(e.generation) && body !== null && body.v === 1 &&
      body.generation === e.generation && body.commitmentId === e.record_id && body.ownerId === e.owner_id && typeof body.event === 'string' &&
      typeof body.committedAt === 'string' && (body.dkVersion === null || typeof body.dkVersion === 'string') &&
      isInt(body.database?.auditSeq) && typeof body.database?.auditMac === 'string';
    if (!ok) {
      invalid = true;
      continue;
    }
    markers.push({ seq: e.seq, mac: e.mac, generation: e.generation!, commitmentId: e.record_id, ownerId: e.owner_id, body: body! });
  }
  markers.forEach((m, i) => {
    if (m.generation !== i + 1 || m.commitmentId !== markers[0]!.commitmentId || m.ownerId !== markers[0]!.ownerId) invalid = true;
  });
  return { markers, invalid };
}

export interface CommitmentVerdict {
  /** none: never committed (both sides agree). committed: both sides agree on generation `generation`. */
  state: 'none' | 'committed' | 'pending' | 'inconsistent';
  generation: number;
  commitmentId: string | null;
  code: CommitmentCode | null;
}

const verdict = (state: CommitmentVerdict['state'], generation: number, commitmentId: string | null, code: CommitmentCode | null): CommitmentVerdict => ({ state, generation, commitmentId, code });

/** Classifies the two sides. Only 'none' and 'committed' establish a commitment state; everything else fails closed. */
export function assessCommitment(d: DatabaseCommitmentEvidence, j: JournalCommitmentEvidence): CommitmentVerdict {
  if (d.invalid || j.invalid) return verdict('inconsistent', 0, null, 'commitment_evidence_invalid');
  const D = d.records.length;
  const J = j.markers.length;
  // The database's own records: generations 1..D, all of its one commitment (derived from its row and owner).
  if (d.committed !== D > 0) return verdict('inconsistent', D, d.commitmentId, 'commitment_evidence_incomplete');
  for (let i = 0; i < D; i++) {
    const r = d.records[i]!;
    if (r.generation !== i + 1 || r.commitmentId !== d.commitmentId) return verdict('inconsistent', D, d.commitmentId, 'commitment_evidence_invalid');
  }
  // Every generation both sides hold: the same identity, event, journal position and mac; generation 1 names the row.
  for (let i = 0; i < Math.min(D, J); i++) {
    const r = d.records[i]!;
    const m = j.markers[i]!;
    if (r.commitmentId !== m.commitmentId || r.event !== m.body.event || r.journalSeq !== m.seq || r.journalMac !== m.mac || m.ownerId !== d.ownerId) {
      return verdict('inconsistent', D, d.commitmentId, 'commitment_evidence_mismatch');
    }
    if (m.body.committedAt !== d.committedAt || m.body.dkVersion !== d.dkVersion) return verdict('inconsistent', D, d.commitmentId, 'commitment_evidence_mismatch');
  }
  if (D > J) return verdict('inconsistent', D, d.commitmentId, 'commitment_marker_missing');
  if (J === D) return D === 0 ? verdict('none', 0, null, null) : verdict('committed', D, d.commitmentId, null);
  // The journal is ahead. Exactly one generation ahead, written against exactly this database's audit head, and (for
  // generation 1) by its owner: an interrupted marker operation. Anything else: this database was rolled back.
  const next = j.markers[D]!;
  if (J === D + 1 && d.head !== null && next.body.database.auditSeq === d.head.seq && next.body.database.auditMac === d.head.mac && next.ownerId === d.ownerId) {
    return verdict('pending', D, next.commitmentId, 'commitment_marker_pending');
  }
  return verdict('inconsistent', D, j.markers[0]!.commitmentId, 'commitment_database_behind');
}

/** Both sides, read and classified (the journal's macs are NOT checked here: gateCheck verifies the chain first). */
export async function commitmentVerdict(db: Database, journalEntries: readonly JournalEntry[]): Promise<CommitmentVerdict> {
  return assessCommitment(await databaseCommitmentEvidence(db), journalCommitmentEvidence(journalEntries));
}

// ---- writing a marker (F10.12 Stage C part 4; the commitment command only) -----------------------------------------

export interface WrittenMarker {
  commitmentId: string;
  generation: number;
  entry: JournalEntry;
  committedAt: string;
  dkVersion: string | null;
}

/**
 * The journal half (write-ahead): the next generation's marker, written against the database's CURRENT audit head. For
 * generation 1 the commitment identity is derived from `now` and the data-key version; later generations name the same
 * commitment. Nothing is written to the primary database.
 */
export async function writeJournalMarker(db: Database, journal: DeletionJournal, now: Date, event = 'committed'): Promise<WrittenMarker> {
  const ownerId = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1'))!.user_id;
  const d = await databaseCommitmentEvidence(db);
  const existing = await journal.commitmentMarkers();
  const generation = existing.length + 1;
  let committedAt: string;
  let dkVersion: string | null;
  if (d.committed) {
    committedAt = d.committedAt!;
    dkVersion = d.dkVersion;
  } else if (existing.length > 0) {
    const first = JSON.parse(existing[0]!.marker!) as { committedAt: string; dkVersion: string | null };
    committedAt = first.committedAt;
    dkVersion = first.dkVersion;
  } else {
    committedAt = now.toISOString();
    dkVersion = (await db.first<{ dk_version: string | null }>('SELECT dk_version FROM encryption_state WHERE id = 1'))!.dk_version;
  }
  const commitmentId = await commitmentIdOf(ownerId, committedAt, dkVersion);
  const head = (await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1'))!;
  const entry = await journal.appendCommitmentMarker({
    commitmentId,
    ownerId,
    generation,
    recordedAt: now,
    marker: markerText({ v: 1, event: generation === 1 ? 'committed' : event, generation, commitmentId, ownerId, committedAt, dkVersion, database: { auditSeq: head.seq, auditMac: head.mac } }),
  });
  return { commitmentId, generation, entry, committedAt, dkVersion };
}

/** The primary half: (generation 1) the commitment row, and the audit entry recording the marker; ONE audited batch. */
export async function recordMarkerInDatabase(db: Database, auditKeys: readonly SessionKey[], now: Date, m: WrittenMarker, event = 'committed'): Promise<void> {
  const ownerId = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1'))!.user_id;
  await withAuditChain(db, auditKeys, async (link) => ({
    statements: [
      ...(m.generation === 1 ? [{ sql: 'INSERT INTO encryption_commitment (id, committed_at, dk_version) VALUES (1, ?, ?)', params: [m.committedAt, m.dkVersion] }] : []),
      (await link.insert({
        userId: ownerId,
        event: COMMITMENT_MARKER_EVENT,
        entityType: 'encryption_commitment',
        entityId: m.commitmentId,
        metadata: { generation: m.generation, event: m.generation === 1 ? 'committed' : event, journalSeq: m.entry.seq, journalMac: m.entry.mac },
      }, now)).statement,
    ],
    result: undefined,
  }));
}

/** A pending marker (the journal half written, the primary half not), reconstructed from the journal for completion. */
export function pendingMarkerOf(entries: readonly JournalEntry[]): WrittenMarker | null {
  const j = journalCommitmentEvidence(entries);
  const last = j.markers.at(-1);
  const entry = entries.find((e) => e.seq === last?.seq);
  if (!last || !entry) return null;
  return { commitmentId: last.commitmentId, generation: last.generation, entry, committedAt: last.body.committedAt, dkVersion: last.body.dkVersion };
}
