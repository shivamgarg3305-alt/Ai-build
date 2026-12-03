-- F10.2: persistent storage for the encryption key hierarchy (docs/ENCRYPTION.md, sections 3 and 10).
--
-- Additive only: no existing table, column, record, audit entry or hash changes, and no application data is encrypted
-- by this stage. The tables hold WRAPPED keys only (AES-256-GCM ciphertext under the server wrapping key or the offline
-- recovery key) and non-secret metadata. No key in usable form is ever stored.
--
-- content_key_hierarchy      one row per owner: the hierarchy exists (a second one cannot be created), the recovery
--                            key's key-check value, and a canary (a random value encrypted under the first data key,
--                            with its keyed hash under the first index key) that proves the keys work together.
-- content_key_versions       each version of the owner's data key (dk), index key (ik) and lookup key (lk), with its
--                            copy wrapped under the offline recovery key (REQUIRED: no version exists without it) and
--                            its key-check value. seq numbers each purpose 1, 2, 3, ... with no gap; the current
--                            version is the highest. Versions are never changed or removed.
-- content_key_server_copies  copies of each version wrapped under a server wrapping key version (w1, w2, ...). Adding a
--                            copy is how the server wrapping key rotates (the key itself never changes). Retiring a
--                            copy erases its ciphertext; nothing is ever deleted.
--
-- Every row belongs to the bound owner (owner_binding). Initialisation, new versions, rotation, retirement and recovery
-- are each ONE atomic batch with their audit-chain entry, so an interruption leaves either the whole change or none.

CREATE TABLE content_key_hierarchy (
  user_id       TEXT PRIMARY KEY REFERENCES users(id),
  format        INTEGER NOT NULL CHECK (format = 1),
  recovery_kcv  TEXT NOT NULL CHECK (length(recovery_kcv) = 32 AND recovery_kcv NOT GLOB '*[^0-9a-f]*'),
  canary        TEXT NOT NULL CHECK (canary LIKE 'enc:v1:%'),
  canary_mac    TEXT NOT NULL CHECK (canary_mac LIKE 'hmac:v1:%'),
  created_at    TEXT NOT NULL
);

CREATE TRIGGER content_key_hierarchy_owner_only BEFORE INSERT ON content_key_hierarchy
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

CREATE TRIGGER content_key_hierarchy_fixed BEFORE UPDATE ON content_key_hierarchy
BEGIN SELECT RAISE(ABORT, 'key_hierarchy_immutable'); END;

CREATE TRIGGER content_key_hierarchy_no_delete BEFORE DELETE ON content_key_hierarchy
BEGIN SELECT RAISE(ABORT, 'key_hierarchy_immutable'); END;

CREATE TABLE content_key_versions (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES content_key_hierarchy(user_id),
  purpose        TEXT NOT NULL CHECK (purpose IN ('dk', 'ik', 'lk')),
  version        TEXT NOT NULL CHECK (version = purpose || seq),
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  recovery_copy  TEXT NOT NULL CHECK (recovery_copy LIKE 'wrap:v1:rk:%'),
  kcv            TEXT NOT NULL CHECK (length(kcv) = 32 AND kcv NOT GLOB '*[^0-9a-f]*'),
  created_at     TEXT NOT NULL,
  UNIQUE (user_id, purpose, seq),
  UNIQUE (user_id, purpose, version)
);

-- Contiguous numbering per purpose, the bound owner only, and an existing hierarchy.
CREATE TRIGGER content_key_versions_new BEFORE INSERT ON content_key_versions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM content_key_hierarchy WHERE user_id = NEW.user_id)
  OR NEW.seq IS NOT (SELECT COALESCE(MAX(seq), 0) + 1 FROM content_key_versions WHERE user_id = NEW.user_id AND purpose = NEW.purpose)
BEGIN SELECT RAISE(ABORT, 'invalid_key_version'); END;

CREATE TRIGGER content_key_versions_fixed BEFORE UPDATE ON content_key_versions
BEGIN SELECT RAISE(ABORT, 'key_version_immutable'); END;

CREATE TRIGGER content_key_versions_no_delete BEFORE DELETE ON content_key_versions
BEGIN SELECT RAISE(ABORT, 'key_version_immutable'); END;

CREATE TABLE content_key_server_copies (
  key_id      TEXT NOT NULL REFERENCES content_key_versions(id),
  wrapper_id  TEXT NOT NULL CHECK (wrapper_id <> 'rk' AND length(wrapper_id) BETWEEN 1 AND 16 AND wrapper_id NOT GLOB '*[^a-z0-9]*'),
  wrapped     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  retired_at  TEXT,
  PRIMARY KEY (key_id, wrapper_id),
  CHECK ((retired_at IS NULL AND wrapped LIKE 'wrap:v1:' || wrapper_id || ':%') OR (retired_at IS NOT NULL AND wrapped = ''))
);

CREATE TRIGGER content_key_server_copies_new BEFORE INSERT ON content_key_server_copies
WHEN NEW.retired_at IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM content_key_versions v WHERE v.id = NEW.key_id AND v.user_id = (SELECT user_id FROM owner_binding WHERE id = 1))
BEGIN SELECT RAISE(ABORT, 'invalid_server_copy'); END;

-- The only change: retiring a live copy (its ciphertext erased, once).
CREATE TRIGGER content_key_server_copies_retire BEFORE UPDATE ON content_key_server_copies
WHEN OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL OR NEW.wrapped IS NOT ''
  OR NEW.key_id IS NOT OLD.key_id OR NEW.wrapper_id IS NOT OLD.wrapper_id OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'invalid_server_copy'); END;

CREATE TRIGGER content_key_server_copies_no_delete BEFORE DELETE ON content_key_server_copies
BEGIN SELECT RAISE(ABORT, 'invalid_server_copy'); END;
