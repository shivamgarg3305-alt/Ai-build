// TEST DATABASES ONLY. A synthetic encryption commitment with its authenticated evidence on both sides, written in the
// write-ahead order the later commitment stage will use (crypto/commitment.ts): the journal marker first, then one
// audited primary batch with the commitment row (generation 1) and the audit entry recording the marker.
//
// Deliberately NOT in src/: nothing in the application or its commands can commit. Every caller is a test running on a
// throwaway database.
import { withAuditChain } from '../src/auth/audit';
import { COMMITMENT_MARKER_EVENT, commitmentIdOf, databaseCommitmentEvidence, markerText } from '../src/crypto/commitment';
import type { Database } from '../src/db/types';
import type { SessionKey } from '../src/env';
import { journalOf, type DeletionJournal, type JournalEntry } from '../src/journal/deletion-journal';

export interface SyntheticMarker {
  commitmentId: string;
  generation: number;
  entry: JournalEntry;
}

/** The journal half: the next generation's marker, written against the database's current audit head. */
export async function writeJournalMarker(db: Database, journal: DeletionJournal, now: Date, event = 'committed'): Promise<SyntheticMarker & { committedAt: string; dkVersion: string | null }> {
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

/** The primary half: (generation 1) the commitment row, and the audit entry recording the marker; one audited batch. */
export async function recordMarkerInDatabase(db: Database, auditKeys: readonly SessionKey[], now: Date, m: SyntheticMarker & { committedAt: string; dkVersion: string | null }, event = 'committed'): Promise<void> {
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

/** TEST DATABASES ONLY: commits (generation 1) or records the next generation, both halves. */
export async function syntheticCommit(db: Database, auditKeys: readonly SessionKey[], now: Date, options: { journal?: DeletionJournal; event?: string } = {}): Promise<SyntheticMarker> {
  const journal = options.journal ?? journalOf(db);
  if (!journal) throw new Error('syntheticCommit needs the deletion journal');
  const m = await writeJournalMarker(db, journal, now, options.event);
  await recordMarkerInDatabase(db, auditKeys, now, m, options.event);
  return m;
}
