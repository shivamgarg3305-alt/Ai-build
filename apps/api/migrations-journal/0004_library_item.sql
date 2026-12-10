-- F6 (docs/LIBRARY.md): the knowledge library's deletions are journaled like every other kind: kind 'library_item'
-- (format 1, as memories and life records). Nothing else changes: the same columns, rules, guards and indexes. SQLite
-- cannot change a CHECK constraint, so the table is rebuilt exactly as in 0003: copied in seq order (every column,
-- macs unchanged), its guard triggers and indexes recreated afterwards.

CREATE TABLE deletion_journal_v4 (
  seq            INTEGER PRIMARY KEY CHECK (seq >= 1),
  entry_id       TEXT NOT NULL UNIQUE CHECK (length(entry_id) = 36),
  kind           TEXT NOT NULL CHECK (kind IN ('memory', 'memory_candidate', 'life_entity', 'life_link', 'conversation', 'preference', 'integration_record', 'integration_records_provider', 'library_item', 'journal_rebuild', 'encryption_commitment')),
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

INSERT INTO deletion_journal_v4 (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at, marker, generation)
SELECT seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at, marker, generation FROM deletion_journal ORDER BY seq;

DROP TRIGGER deletion_journal_no_update;
DROP TRIGGER deletion_journal_no_delete;
DROP TRIGGER deletion_journal_in_order;
DROP TRIGGER deletion_journal_head_forward;
DROP TRIGGER deletion_journal_commitment_generation;
DROP INDEX idx_deletion_journal_rebuild;
DROP INDEX idx_deletion_journal_commitment;
DROP TABLE deletion_journal;
ALTER TABLE deletion_journal_v4 RENAME TO deletion_journal;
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
