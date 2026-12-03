-- F2.5: tamper-evident audit history (HMAC chain, protected chain head, legacy baseline).
--
-- Every new audit_logs row carries chain_seq (1, 2, 3, ...), prev_hash (the mac of the row before it, or 64 zeros for
-- the first), mac (HMAC-SHA-256 under the audit key named by key_version, over a canonical serialisation of the row
-- including prev_hash) and key_version. The application computes the mac; the database enforces the linkage:
--
--   * a row may only be inserted as the immediate successor of the chain head (compare-and-swap in a trigger); a
--     concurrent writer that lost the race is aborted with 'audit_chain_conflict' (its whole batch rolls back) and retries;
--   * the head is advanced ONLY by the insert trigger, from the row just inserted, in the same statement: it is derived
--     from the chain, never written independently, and it can only move forward by exactly one existing row;
--   * audit rows are append-only (no UPDATE, no DELETE) and the head can be neither deleted nor rolled back.
--
-- Legacy rows (written before this migration) keep their data and ids unchanged; they have chain_seq NULL. Their count
-- is frozen here. The application seals them once, as chain entry 1 ('audit.legacy_sealed', an HMAC digest of every
-- legacy row), because SQL cannot compute an HMAC. Until that entry exists, verification reports 'unsealed', never
-- 'verified'. No row of any table is rewritten or deleted.
--
-- LIMIT (documented, not hidden): the chain and the head live in the same database. Anyone who can drop these triggers
-- AND holds the audit key can rewrite history undetectably. Without the key, any change is detected by verification.

ALTER TABLE audit_logs ADD COLUMN chain_seq INTEGER;
ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_logs ADD COLUMN mac TEXT;
ALTER TABLE audit_logs ADD COLUMN key_version TEXT;
CREATE UNIQUE INDEX idx_audit_chain_seq ON audit_logs(chain_seq) WHERE chain_seq IS NOT NULL;

CREATE TABLE audit_chain_head (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  seq          INTEGER NOT NULL CHECK (seq >= 0),
  mac          TEXT NOT NULL,
  legacy_count INTEGER NOT NULL CHECK (legacy_count >= 0),
  updated_at   TEXT NOT NULL
);
INSERT INTO audit_chain_head (id, seq, mac, legacy_count, updated_at)
SELECT 1, 0, '0000000000000000000000000000000000000000000000000000000000000000', COUNT(*), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM audit_logs;

-- Every new row must be a complete chain entry AND the immediate successor of the head (compare-and-swap). One
-- trigger, so the checks run in this order: an incomplete row is a programming error ('audit_chain_required', never
-- retried); a lost race is 'audit_chain_conflict' (the writer rebuilds its batch and retries).
CREATE TRIGGER audit_logs_chain_insert BEFORE INSERT ON audit_logs
BEGIN
  SELECT CASE
    WHEN NEW.chain_seq IS NULL OR NEW.prev_hash IS NULL OR NEW.mac IS NULL OR NEW.key_version IS NULL
      OR length(NEW.mac) <> 64 OR length(NEW.prev_hash) <> 64
      THEN RAISE(ABORT, 'audit_chain_required')
    WHEN NEW.chain_seq IS NOT (SELECT seq + 1 FROM audit_chain_head WHERE id = 1)
      OR NEW.prev_hash IS NOT (SELECT mac FROM audit_chain_head WHERE id = 1)
      THEN RAISE(ABORT, 'audit_chain_conflict')
  END;
END;

-- The head follows the chain, atomically with the insert.
CREATE TRIGGER audit_logs_chain_advance AFTER INSERT ON audit_logs
BEGIN
  UPDATE audit_chain_head SET seq = NEW.chain_seq, mac = NEW.mac, updated_at = NEW.created_at WHERE id = 1;
END;

-- Append-only history. (This also means an account with audit history cannot be deleted: the users foreign key's
-- SET NULL would be an update. Accounts are never deleted today.)
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TRIGGER audit_logs_no_delete BEFORE DELETE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- The head moves forward by exactly one, to an existing row's mac, and its legacy baseline never changes.
CREATE TRIGGER audit_chain_head_forward_only BEFORE UPDATE ON audit_chain_head
WHEN NEW.id IS NOT OLD.id
  OR NEW.seq IS NOT OLD.seq + 1
  OR NEW.mac IS NOT (SELECT mac FROM audit_logs WHERE chain_seq = NEW.seq)
  OR NEW.legacy_count IS NOT OLD.legacy_count
BEGIN SELECT RAISE(ABORT, 'audit_head_protected'); END;

CREATE TRIGGER audit_chain_head_no_delete BEFORE DELETE ON audit_chain_head
BEGIN SELECT RAISE(ABORT, 'audit_head_protected'); END;
