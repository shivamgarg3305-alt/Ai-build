// TEST DATABASES ONLY. A synthetic encryption commitment with its authenticated evidence on both sides, in the
// write-ahead order of the commitment command (crypto/commit.ts): the journal marker first, then one audited primary
// batch with the commitment row (generation 1) and the audit entry recording the marker. The two halves are the
// application's own (crypto/commitment.ts); this fixture only composes them on throwaway test databases.
import { recordMarkerInDatabase, writeJournalMarker, type WrittenMarker } from '../src/crypto/commitment';
import type { Database } from '../src/db/types';
import type { SessionKey } from '../src/env';
import { journalOf, type DeletionJournal } from '../src/journal/deletion-journal';

export type SyntheticMarker = WrittenMarker;
export { recordMarkerInDatabase, writeJournalMarker };

/** TEST DATABASES ONLY: commits (generation 1) or records the next generation, both halves. */
export async function syntheticCommit(db: Database, auditKeys: readonly SessionKey[], now: Date, options: { journal?: DeletionJournal; event?: string } = {}): Promise<SyntheticMarker> {
  const journal = options.journal ?? journalOf(db);
  if (!journal) throw new Error('syntheticCommit needs the deletion journal');
  const m = await writeJournalMarker(db, journal, now, options.event);
  await recordMarkerInDatabase(db, auditKeys, now, m, options.event);
  return m;
}
