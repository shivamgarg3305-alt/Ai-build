-- F2.3: trusted devices and owner recovery codes (PAPPU F2 v2 §1-§2, v2.1 §1; approved as migration
-- "0006_devices_recovery" in the F2 plan, numbered 0008 here because 0006 and 0007 were used by F2.2 corrections).

-- ---- Trusted devices -------------------------------------------------------------------------------------------
-- A device is identified by an HttpOnly __Host- cookie "<id>.<secret>". Only HMAC(DEVICE_KEYS[key_version], secret)
-- is stored, never the secret, and every presentation is looked up here, so each device is individually revocable.
-- Devices are never deleted, only revoked (revoked_at + revoked_reason), so history and references stay intact.
-- Rotation on every successful sign-in from the device: the previous hash is kept only to detect replay
-- (prev_token_hash), with a short grace period for concurrent legitimate sign-ins (prev_valid_until).
CREATE TABLE trusted_devices (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  token_hash        TEXT NOT NULL,
  prev_token_hash   TEXT,
  prev_valid_until  TEXT,
  key_version       TEXT NOT NULL,
  generation        INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  label             TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  last_used_at      TEXT NOT NULL,
  rotated_at        TEXT,
  expires_at        TEXT NOT NULL,
  revoked_at        TEXT,
  revoked_reason    TEXT CHECK (revoked_reason IN ('owner', 'password_change', 'sign_out', 'recovery', 'failures', 'reuse_detected', 'limit')),
  fail_count        INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
  fail_window_start TEXT,
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX idx_trusted_devices_user ON trusted_devices(user_id, revoked_at);

-- The trusted device a session was created on. Revoking a device revokes its sessions in the same batch.
-- Existing sessions have no device (NULL).
ALTER TABLE sessions ADD COLUMN device_id TEXT REFERENCES trusted_devices(id);
CREATE INDEX idx_sessions_device ON sessions(device_id);

-- ---- Recovery codes --------------------------------------------------------------------------------------------
-- Codes are 20 base32 characters (100 bits) and are stored only as SHA-256 hashes. A new batch supersedes the previous
-- one in the same transaction; the partial unique index guarantees at most ONE current batch per user even under
-- concurrent generation. A code is claimed exactly once: used_at and used_claim are set together by one conditional
-- UPDATE, and everything a recovery does is conditional on that claim (see src/auth/recovery.ts).
CREATE TABLE recovery_batches (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  created_at    TEXT NOT NULL,
  superseded_at TEXT
);
CREATE UNIQUE INDEX idx_recovery_batches_current ON recovery_batches(user_id) WHERE superseded_at IS NULL;

CREATE TABLE recovery_codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  batch_id   TEXT NOT NULL REFERENCES recovery_batches(id),
  code_hash  TEXT NOT NULL CHECK (length(code_hash) = 64),
  used_at    TEXT,
  used_claim TEXT,
  UNIQUE (batch_id, code_hash),
  CHECK ((used_at IS NULL) = (used_claim IS NULL))
);
CREATE INDEX idx_recovery_codes_lookup ON recovery_codes(user_id, code_hash);

-- Set when the password was reset with a recovery code; shown at every sign-in until the owner acknowledges it.
ALTER TABLE users ADD COLUMN recovery_notice_at TEXT;
