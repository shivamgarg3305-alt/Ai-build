-- The deletion journal (docs/ENCRYPTION.md section 12, decision 5). Its OWN database: a separate SQLite file in a
-- different directory from the primary database (never inside it or its backups). One entry per step of a deletion:
-- 'intent' before the primary deletion, 'committed' after it. No content, no titles and no hashes of content: only
-- the kind, the record id, the owner, the phase and the time.
--
-- Integrity: each entry's mac = HMAC(DELETION_JOURNAL_KEYS[key_version], canonical entry), chained through prev_mac
-- (the previous entry's mac; '' for the first), with a protected head (head_mac over the head's seq and mac). The same
-- construction as the F2.5 audit chain, with its own key set. These rules make the journal append-only and in order.

CREATE TABLE deletion_journal (
  seq          INTEGER PRIMARY KEY CHECK (seq >= 1),
  entry_id     TEXT NOT NULL UNIQUE CHECK (length(entry_id) = 36),
  kind         TEXT NOT NULL CHECK (kind IN ('memory', 'memory_candidate', 'life_entity', 'life_link', 'conversation', 'preference', 'integration_record', 'integration_records_provider')),
  record_id    TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 200),
  owner_id     TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 200),
  phase        TEXT NOT NULL CHECK (phase IN ('intent', 'committed')),
  deleted_at   TEXT NOT NULL,
  prev_mac     TEXT NOT NULL,
  key_version  TEXT NOT NULL,
  mac          TEXT NOT NULL CHECK (length(mac) = 64)
);

-- The protected head: the newest entry's seq and mac, and head_mac = HMAC(key, head). Created (seq 0) on first use.
CREATE TABLE deletion_journal_head (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  seq          INTEGER NOT NULL CHECK (seq >= 0),
  mac          TEXT NOT NULL,
  key_version  TEXT NOT NULL,
  head_mac     TEXT NOT NULL CHECK (length(head_mac) = 64),
  updated_at   TEXT NOT NULL
);

CREATE TRIGGER deletion_journal_no_update BEFORE UPDATE ON deletion_journal
BEGIN SELECT RAISE(ABORT, 'journal_append_only'); END;
CREATE TRIGGER deletion_journal_no_delete BEFORE DELETE ON deletion_journal
BEGIN SELECT RAISE(ABORT, 'journal_append_only'); END;
-- An entry must extend the head exactly: the next seq, chained to the head's mac.
CREATE TRIGGER deletion_journal_in_order BEFORE INSERT ON deletion_journal
WHEN NEW.seq IS NOT (SELECT seq + 1 FROM deletion_journal_head WHERE id = 1)
  OR NEW.prev_mac IS NOT (SELECT mac FROM deletion_journal_head WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'journal_out_of_order'); END;
-- The head only moves forward, onto the entry just written.
CREATE TRIGGER deletion_journal_head_forward BEFORE UPDATE ON deletion_journal_head
WHEN NEW.id IS NOT OLD.id OR NEW.seq IS NOT OLD.seq + 1
  OR NOT EXISTS (SELECT 1 FROM deletion_journal WHERE seq = NEW.seq AND mac = NEW.mac)
BEGIN SELECT RAISE(ABORT, 'journal_head_forward_only'); END;
CREATE TRIGGER deletion_journal_head_no_delete BEFORE DELETE ON deletion_journal_head
BEGIN SELECT RAISE(ABORT, 'journal_append_only'); END;
