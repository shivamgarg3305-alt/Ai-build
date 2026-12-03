-- F2.1: account protection and owner binding (PAPPU F2 v2.3 specification).

-- ---- The designated PAPPU owner -------------------------------------------------------------------------
-- Exactly one row (id = 1) ever. It is written in the same transaction as the bootstrap registration, and is
-- immutable afterwards: changing the owner is a future decision, not an operation. A session belonging to any
-- other account never carries owner authority. A missing binding means owner authority fails closed.
CREATE TABLE owner_binding (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  user_id  TEXT NOT NULL UNIQUE REFERENCES users(id),
  bound_at TEXT NOT NULL
);

CREATE TRIGGER owner_binding_no_update BEFORE UPDATE ON owner_binding
BEGIN
  SELECT RAISE(ABORT, 'owner_binding_immutable');
END;

CREATE TRIGGER owner_binding_no_delete BEFORE DELETE ON owner_binding
BEGIN
  SELECT RAISE(ABORT, 'owner_binding_immutable');
END;

-- Backfill for databases created before F2.1: bind the existing user if and only if exactly one user exists.
-- Zero users: the binding is written by the bootstrap registration. Two or more: nothing is guessed; the table
-- stays empty and owner authority fails closed until the owner diagnoses the database.
INSERT INTO owner_binding (id, user_id, bound_at)
SELECT 1, id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM users
WHERE (SELECT COUNT(*) FROM users) = 1;

-- ---- Login throttling ----------------------------------------------------------------------------------
-- One row per throttle key. Keys are HMACs under a versioned THROTTLE_KEYS key (independent of the session keys);
-- key_id names the key that produced key_hash. No email or IP address is stored in clear. Every row decays, and rows
-- idle for more than 24 hours are deleted. During rotation, a record under an older key is still found and is
-- re-keyed to the current key the next time it is touched.
-- The table is capped by the application (stalest IP rows removed first; the owner's account row never).
CREATE TABLE auth_throttle (
  key_hash        TEXT PRIMARY KEY,
  key_id          TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('ip', 'account', 'global')),
  failures        INTEGER NOT NULL CHECK (failures >= 0),
  window_start    TEXT NOT NULL,
  next_allowed_at TEXT,
  engaged_at      TEXT,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_auth_throttle_kind_updated ON auth_throttle(kind, updated_at);

-- ---- Versioned session keys ----------------------------------------------------------------------------
-- The id of the key whose HMAC produced token_hash. Sessions created before F2.1 used the single SESSION_SECRET,
-- which the configuration exposes as key id 'v1'.
ALTER TABLE sessions ADD COLUMN key_version TEXT NOT NULL DEFAULT 'v1';
