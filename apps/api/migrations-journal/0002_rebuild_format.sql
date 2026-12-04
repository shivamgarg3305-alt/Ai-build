-- Journal format 2: rebuilt entries and rebuild markers (docs/ENCRYPTION.md section 12, "Recovery").
--
-- format 1   every entry written by live deletions (unchanged; its mac is the v1 mac). origin, evidence_class,
--            category, evidence, rebuild_id, recorded_at and marker are all NULL.
-- format 2   written only by the host recovery command, inside a rebuild block:
--              kind 'journal_rebuild', phase 'begin' | 'end'   the block's markers; marker = canonical JSON
--              any deletion kind, phase 'committed'            a rebuilt entry: origin 'rebuilt', evidence_class
--                                                              'confirmed' | 'inferred', its category and evidence
--                                                              codes (ids and codes only, never content)
--            The v2 mac covers every column.
--
-- SQLite cannot change a CHECK constraint, so the table is rebuilt: copied in seq order, its guard triggers recreated
-- afterwards (they refer to the head, which is unchanged).

CREATE TABLE deletion_journal_v2 (
  seq            INTEGER PRIMARY KEY CHECK (seq >= 1),
  entry_id       TEXT NOT NULL UNIQUE CHECK (length(entry_id) = 36),
  kind           TEXT NOT NULL CHECK (kind IN ('memory', 'memory_candidate', 'life_entity', 'life_link', 'conversation', 'preference', 'integration_record', 'integration_records_provider', 'journal_rebuild')),
  record_id      TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 200),
  owner_id       TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 200),
  phase          TEXT NOT NULL CHECK (phase IN ('intent', 'committed', 'begin', 'end')),
  deleted_at     TEXT NOT NULL,
  prev_mac       TEXT NOT NULL,
  key_version    TEXT NOT NULL,
  mac            TEXT NOT NULL CHECK (length(mac) = 64),
  format         INTEGER NOT NULL DEFAULT 1 CHECK (format IN (1, 2)),
  origin         TEXT,
  evidence_class TEXT,
  category       TEXT,
  evidence       TEXT,
  rebuild_id     TEXT,
  recorded_at    TEXT,
  marker         TEXT,
  -- COALESCE: in SQLite a CHECK that evaluates to NULL PASSES; a missing value must refuse the row instead.
  CHECK (COALESCE(
    (format = 1 AND kind <> 'journal_rebuild' AND phase IN ('intent', 'committed')
      AND origin IS NULL AND evidence_class IS NULL AND category IS NULL AND evidence IS NULL AND rebuild_id IS NULL AND recorded_at IS NULL AND marker IS NULL)
    OR (format = 2 AND kind = 'journal_rebuild' AND phase IN ('begin', 'end') AND origin = 'rebuilt'
      AND evidence_class IS NULL AND category IS NULL AND evidence IS NULL AND rebuild_id = record_id AND length(rebuild_id) = 36
      AND recorded_at IS NOT NULL AND marker IS NOT NULL)
    OR (format = 2 AND kind <> 'journal_rebuild' AND phase = 'committed' AND origin = 'rebuilt'
      AND evidence_class IN ('confirmed', 'inferred') AND length(category) BETWEEN 1 AND 64 AND length(evidence) BETWEEN 1 AND 2000
      AND length(rebuild_id) = 36 AND recorded_at IS NOT NULL AND marker IS NULL)
  , 0))
);

INSERT INTO deletion_journal_v2 (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format)
SELECT seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, 1 FROM deletion_journal ORDER BY seq;

DROP TRIGGER deletion_journal_no_update;
DROP TRIGGER deletion_journal_no_delete;
DROP TRIGGER deletion_journal_in_order;
DROP TRIGGER deletion_journal_head_forward;
DROP TABLE deletion_journal;
ALTER TABLE deletion_journal_v2 RENAME TO deletion_journal;
CREATE INDEX idx_deletion_journal_rebuild ON deletion_journal(rebuild_id) WHERE rebuild_id IS NOT NULL;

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
