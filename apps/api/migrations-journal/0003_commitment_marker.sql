-- Journal format 3: the external commitment marker (docs/ENCRYPTION.md, "F10.12 Stage C preparation part 2"; owner
-- decision 2). Encryption commitment, once established, is recorded HERE as well as in the primary database, so that a
-- database-only rollback (restoring or swapping in an older primary database) can never silently undo it.
--
-- format 3   kind 'encryption_commitment', phase 'marker', origin 'commitment':
--              record_id    the commitment identity (derived from the owner, commit time and data-key version)
--              generation   1, 2, 3 ... strictly in order (generation 1 is the commitment itself); unique
--              marker       canonical JSON: the event, the identity, and the primary audit-chain head the marker was
--                           written against (write-ahead: the journal marker first, then the primary records it)
--              recorded_at  when it was written
--            The v3 mac covers every column (generation included). No content, no keys, no hashes of content.
--
-- Nothing here writes a marker: this migration only allows the format. A journal without markers behaves exactly as
-- before. SQLite cannot change a CHECK constraint, so the table is rebuilt (as in 0002): copied in seq order, its guard
-- triggers recreated afterwards (they refer to the head, which is unchanged).

CREATE TABLE deletion_journal_v3 (
  seq            INTEGER PRIMARY KEY CHECK (seq >= 1),
  entry_id       TEXT NOT NULL UNIQUE CHECK (length(entry_id) = 36),
  kind           TEXT NOT NULL CHECK (kind IN ('memory', 'memory_candidate', 'life_entity', 'life_link', 'conversation', 'preference', 'integration_record', 'integration_records_provider', 'journal_rebuild', 'encryption_commitment')),
  record_id      TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 200),
  owner_id       TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 200),
  phase          TEXT NOT NULL CHECK (phase IN ('intent', 'committed', 'begin', 'end', 'marker')),
  deleted_at     TEXT NOT NULL,
  prev_mac       TEXT NOT NULL,
  key_version    TEXT NOT NULL,
  mac            TEXT NOT NULL CHECK (length(mac) = 64),
  format         INTEGER NOT NULL DEFAULT 1 CHECK (format IN (1, 2, 3)),
  origin         TEXT,
  evidence_class TEXT,
  category       TEXT,
  evidence       TEXT,
  rebuild_id     TEXT,
  recorded_at    TEXT,
  marker         TEXT,
  generation     INTEGER,
  -- COALESCE: in SQLite a CHECK that evaluates to NULL PASSES; a missing value must refuse the row instead.
  CHECK (COALESCE(
    (format = 1 AND kind NOT IN ('journal_rebuild', 'encryption_commitment') AND phase IN ('intent', 'committed')
      AND origin IS NULL AND evidence_class IS NULL AND category IS NULL AND evidence IS NULL AND rebuild_id IS NULL AND recorded_at IS NULL AND marker IS NULL AND generation IS NULL)
    OR (format = 2 AND kind = 'journal_rebuild' AND phase IN ('begin', 'end') AND origin = 'rebuilt'
      AND evidence_class IS NULL AND category IS NULL AND evidence IS NULL AND rebuild_id = record_id AND length(rebuild_id) = 36
      AND recorded_at IS NOT NULL AND marker IS NOT NULL AND generation IS NULL)
    OR (format = 2 AND kind NOT IN ('journal_rebuild', 'encryption_commitment') AND phase = 'committed' AND origin = 'rebuilt'
      AND evidence_class IN ('confirmed', 'inferred') AND length(category) BETWEEN 1 AND 64 AND length(evidence) BETWEEN 1 AND 2000
      AND length(rebuild_id) = 36 AND recorded_at IS NOT NULL AND marker IS NULL AND generation IS NULL)
    OR (format = 3 AND kind = 'encryption_commitment' AND phase = 'marker' AND origin = 'commitment'
      AND evidence_class IS NULL AND category IS NULL AND evidence IS NULL AND rebuild_id IS NULL
      AND recorded_at IS NOT NULL AND length(marker) BETWEEN 2 AND 2000 AND generation >= 1)
  , 0))
);

INSERT INTO deletion_journal_v3 (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at, marker)
SELECT seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at, marker FROM deletion_journal ORDER BY seq;

DROP TRIGGER deletion_journal_no_update;
DROP TRIGGER deletion_journal_no_delete;
DROP TRIGGER deletion_journal_in_order;
DROP TRIGGER deletion_journal_head_forward;
DROP INDEX idx_deletion_journal_rebuild;
DROP TABLE deletion_journal;
ALTER TABLE deletion_journal_v3 RENAME TO deletion_journal;
CREATE INDEX idx_deletion_journal_rebuild ON deletion_journal(rebuild_id) WHERE rebuild_id IS NOT NULL;
-- One marker per generation (and the index the commitment check reads).
CREATE UNIQUE INDEX idx_deletion_journal_commitment ON deletion_journal(generation) WHERE generation IS NOT NULL;

CREATE TRIGGER deletion_journal_no_update BEFORE UPDATE ON deletion_journal
BEGIN SELECT RAISE(ABORT, 'journal_append_only'); END;
CREATE TRIGGER deletion_journal_no_delete BEFORE DELETE ON deletion_journal
BEGIN SELECT RAISE(ABORT, 'journal_append_only'); END;
CREATE TRIGGER deletion_journal_in_order BEFORE INSERT ON deletion_journal
WHEN NEW.seq IS NOT (SELECT seq + 1 FROM deletion_journal_head WHERE id = 1)
  OR NEW.prev_mac IS NOT (SELECT mac FROM deletion_journal_head WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'journal_out_of_order'); END;
CREATE TRIGGER deletion_journal_head_forward BEFORE UPDATE ON deletion_journal_head
WHEN NEW.id IS NOT OLD.id OR NEW.seq IS NOT OLD.seq + 1
  OR NOT EXISTS (SELECT 1 FROM deletion_journal WHERE seq = NEW.seq AND mac = NEW.mac)
BEGIN SELECT RAISE(ABORT, 'journal_head_forward_only'); END;
-- The marker's generation is the next one, and every later generation names the same commitment and owner as the first.
CREATE TRIGGER deletion_journal_commitment_generation BEFORE INSERT ON deletion_journal
WHEN NEW.format = 3 AND (
       NEW.generation IS NOT (SELECT COUNT(*) + 1 FROM deletion_journal WHERE format = 3)
    OR (NEW.generation > 1 AND NEW.record_id IS NOT (SELECT record_id FROM deletion_journal WHERE format = 3 AND generation = 1))
    OR (NEW.generation > 1 AND NEW.owner_id IS NOT (SELECT owner_id FROM deletion_journal WHERE format = 3 AND generation = 1)))
BEGIN SELECT RAISE(ABORT, 'journal_commitment_generation'); END;
