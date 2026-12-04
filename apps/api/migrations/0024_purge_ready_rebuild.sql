-- evie:rebuild
-- evie:tables users,trusted_devices,messages,user_preferences,personality_settings,notification_preferences,memories,memory_versions,life_entities,life_entity_versions,integration_records,integration_connections,action_requests,action_approvals,exchange_requests,operator_sandbox_items
-- evie:replace users_dual_write_insert,users_dual_write_update,users_keyed_hash_insert,users_keyed_hash_update,trusted_devices_dual_write_insert,trusted_devices_dual_write_update,messages_dual_write_insert,messages_dual_write_update,user_preferences_dual_write_insert,user_preferences_dual_write_update,personality_settings_dual_write_insert,personality_settings_dual_write_update,notification_preferences_dual_write_insert,notification_preferences_dual_write_update,memories_dual_write_insert,memories_dual_write_update,memories_keyed_hash_insert,memories_keyed_hash_update,memories_valid_update,memory_versions_append_only,memory_versions_dual_write_insert,memory_versions_dual_write_update,life_entities_change,life_entities_dual_write_insert,life_entities_dual_write_update,life_versions_append_only,life_entity_versions_dual_write_insert,life_entity_versions_dual_write_update,integration_records_dual_write_insert,integration_records_dual_write_update,integration_records_keyed_hash_insert,integration_records_keyed_hash_update,integration_records_change,integration_connections_change,integration_connections_dual_write_insert,integration_connections_dual_write_update,action_requests_purpose_fixed,action_requests_transition,action_requests_dual_write_insert,action_requests_dual_write_update,action_requests_token_update,action_requests_keyed_hash_insert,action_requests_keyed_hash_update,action_approvals_new,action_approvals_consume_once,action_approvals_mac_update,exchange_requests_owner_immutable,exchange_requests_completed_final,operator_sandbox_items_change,operator_sandbox_items_dual_write_insert,operator_sandbox_items_dual_write_update,sessions_dual_write_insert,sessions_dual_write_update,conversations_dual_write_insert,conversations_dual_write_update,life_links_dual_write_insert,life_links_dual_write_update,life_links_change
-- evie:add encryption_commitment,encryption_commitment_insert,encryption_commitment_no_update,encryption_commitment_no_delete,encryption_state_committed,memories_commitment_derived,life_entities_commitment_derived,action_approvals_hash_insert,exchange_requests_hash_insert,exchange_requests_hash_retention,idx_users_email
-- evie:drop sqlite_autoindex_users_2
-- evie:add-columns exchange_requests.request_hash_cleared_at
--
-- F10.12 Stage B: purge-ready schema (docs/ENCRYPTION.md, "F10.12 Stage B"). GENERATED from the schema after 0023 by
-- the Stage B generator; reviewed. A TABLE-REBUILD migration: it runs only through the guarded path in
-- src/db/migrate-node.ts (foreign keys off and legacy_alter_table on, set outside the transaction; every row and rowid
-- copied; then, before COMMIT, an exact comparison of every schema object, column, row count and per-column hash
-- against the directives above, foreign_key_check and integrity_check; any difference rolls everything back).
--
-- Nothing here purges, rewrites or removes plaintext, and nothing commits encryption: encryption_commitment is created
-- EMPTY, and while it is empty every replaced rule behaves exactly as before. Once (in a later, separately approved
-- stage) it holds its row, a value may be PURGED: plaintext NULL with its encrypted copy and keyed hashes kept. A purged
-- value is never confused with an ERASED one (empty or NULL plaintext with NO encrypted copy), never loses its copy
-- except by erasure of its row, and never gets plaintext back.

-- evie:step commitment
CREATE TABLE encryption_commitment (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  committed_at  TEXT NOT NULL,
  dk_version    TEXT
);
-- Commitment is irreversible: one row, inserted only while encrypted storage is verified, never changed or removed.
CREATE TRIGGER encryption_commitment_insert BEFORE INSERT ON encryption_commitment
WHEN (SELECT state FROM encryption_state WHERE id = 1) IS NOT 'verified'
BEGIN SELECT RAISE(ABORT, 'commitment_requires_verified'); END;
CREATE TRIGGER encryption_commitment_no_update BEFORE UPDATE ON encryption_commitment
BEGIN SELECT RAISE(ABORT, 'commitment_final'); END;
CREATE TRIGGER encryption_commitment_no_delete BEFORE DELETE ON encryption_commitment
BEGIN SELECT RAISE(ABORT, 'commitment_final'); END;
-- After commitment the state stays 'verified' (no rollback can clear copies).
CREATE TRIGGER encryption_state_committed BEFORE UPDATE ON encryption_state
WHEN EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.state IS NOT 'verified'
BEGIN SELECT RAISE(ABORT, 'commitment_final'); END;
-- users: the NOCASE uniqueness of email moves from the column constraint to an index (NULL once purged; email_lookup
-- stays UNIQUE).

-- evie:step users
ALTER TABLE users RENAME TO users__f1012b_old;
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT COLLATE NOCASE,
  display_name  TEXT,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
, recovery_notice_at TEXT, email_ct TEXT CHECK (email_ct IS NULL OR email_ct LIKE 'enc:v1:%'), display_name_ct TEXT CHECK (display_name_ct IS NULL OR display_name_ct LIKE 'enc:v1:%'), email_lookup TEXT CHECK (email_lookup IS NULL OR email_lookup LIKE 'hmac:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (email IS NOT NULL OR email_ct IS NOT NULL),
  CHECK (display_name IS NOT NULL OR display_name_ct IS NOT NULL),
  CHECK (email IS NOT NULL OR email_lookup IS NOT NULL)
);
INSERT INTO users (rowid, id, email, display_name, password_hash, created_at, updated_at, recovery_notice_at, email_ct, display_name_ct, email_lookup) SELECT rowid, id, email, display_name, password_hash, created_at, updated_at, recovery_notice_at, email_ct, display_name_ct, email_lookup FROM users__f1012b_old;
DROP TABLE users__f1012b_old;
CREATE UNIQUE INDEX idx_users_email ON users(email COLLATE NOCASE) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX idx_users_email_lookup ON users(email_lookup) WHERE email_lookup IS NOT NULL;
CREATE TRIGGER users_dual_write_insert BEFORE INSERT ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.email_ct IS NOT NULL OR NEW.display_name_ct IS NOT NULL
       ELSE (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (COALESCE(NEW.email, '') = '') <> (NEW.email_ct IS NULL))
         OR ((NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.email IS NOT NULL AND NEW.email <> '')
         OR (NOT (NEW.display_name IS NULL AND NEW.display_name_ct IS NOT NULL) AND (COALESCE(NEW.display_name, '') = '') <> (NEW.display_name_ct IS NULL))
         OR ((NEW.display_name IS NULL AND NEW.display_name_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.display_name IS NOT NULL AND NEW.display_name <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER users_dual_write_update BEFORE UPDATE ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.email_ct IS NOT NULL AND NEW.email_ct IS NOT OLD.email_ct) OR (NEW.display_name_ct IS NOT NULL AND NEW.display_name_ct IS NOT OLD.display_name_ct)
       ELSE (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (COALESCE(NEW.email, '') = '' AND NEW.email_ct IS NOT NULL AND (NEW.email_ct IS NOT OLD.email_ct OR (NEW.email IS NOT OLD.email COLLATE BINARY))))
         OR (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (NOT (COALESCE(NEW.email, '') = '') AND (NEW.email IS NOT OLD.email COLLATE BINARY) AND (NEW.email_ct IS NULL OR NEW.email_ct IS OLD.email_ct)))
         OR ((NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.email IS NOT NULL AND NEW.email_ct IS NOT OLD.email_ct)))
         OR (OLD.email IS NULL AND OLD.email_ct IS NOT NULL AND NEW.email_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.email IS NOT NULL AND NEW.email <> '' AND NEW.email IS NOT OLD.email COLLATE BINARY AND NOT (0))
         OR (NOT (NEW.display_name IS NULL AND NEW.display_name_ct IS NOT NULL) AND (COALESCE(NEW.display_name, '') = '' AND NEW.display_name_ct IS NOT NULL AND (NEW.display_name_ct IS NOT OLD.display_name_ct OR (NEW.display_name IS NOT OLD.display_name COLLATE BINARY))))
         OR (NOT (NEW.display_name IS NULL AND NEW.display_name_ct IS NOT NULL) AND (NOT (COALESCE(NEW.display_name, '') = '') AND (NEW.display_name IS NOT OLD.display_name COLLATE BINARY) AND (NEW.display_name_ct IS NULL OR NEW.display_name_ct IS OLD.display_name_ct)))
         OR ((NEW.display_name IS NULL AND NEW.display_name_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.display_name IS NOT NULL AND NEW.display_name_ct IS NOT OLD.display_name_ct)))
         OR (OLD.display_name IS NULL AND OLD.display_name_ct IS NOT NULL AND NEW.display_name_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.display_name IS NOT NULL AND NEW.display_name <> '' AND NEW.display_name IS NOT OLD.display_name COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER users_keyed_hash_insert BEFORE INSERT ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.email_lookup IS NOT NULL
       ELSE (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (COALESCE(NEW.email, '') = '') <> (NEW.email_lookup IS NULL))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER users_keyed_hash_update BEFORE UPDATE ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.email_lookup IS NOT NULL AND NEW.email_lookup IS NOT OLD.email_lookup)
       ELSE (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND ((COALESCE(NEW.email, '') = '') AND NEW.email_lookup IS NOT NULL AND (NEW.email_lookup IS NOT OLD.email_lookup OR (NEW.email IS NOT OLD.email COLLATE BINARY))))
         OR (NOT (NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND (NOT (COALESCE(NEW.email, '') = '') AND (NEW.email IS NOT OLD.email COLLATE BINARY) AND (NEW.email_lookup IS NULL OR NEW.email_lookup IS OLD.email_lookup)))
         OR ((NEW.email IS NULL AND NEW.email_ct IS NOT NULL) AND NOT (OLD.email IS NULL AND OLD.email_ct IS NOT NULL) AND NEW.email_lookup IS NOT OLD.email_lookup)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

-- evie:step trusted_devices
ALTER TABLE trusted_devices RENAME TO trusted_devices__f1012b_old;
CREATE TABLE trusted_devices (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  token_hash        TEXT NOT NULL,
  prev_token_hash   TEXT,
  prev_valid_until  TEXT,
  key_version       TEXT NOT NULL,
  generation        INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  label             TEXT,
  created_at        TEXT NOT NULL,
  last_used_at      TEXT NOT NULL,
  rotated_at        TEXT,
  expires_at        TEXT NOT NULL,
  revoked_at        TEXT,
  revoked_reason    TEXT CHECK (revoked_reason IN ('owner', 'password_change', 'sign_out', 'recovery', 'failures', 'reuse_detected', 'limit')),
  fail_count        INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
  fail_window_start TEXT, label_ct TEXT CHECK (label_ct IS NULL OR label_ct LIKE 'enc:v1:%'),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (label IS NOT NULL OR label_ct IS NOT NULL)
);
INSERT INTO trusted_devices (rowid, id, user_id, token_hash, prev_token_hash, prev_valid_until, key_version, generation, label, created_at, last_used_at, rotated_at, expires_at, revoked_at, revoked_reason, fail_count, fail_window_start, label_ct) SELECT rowid, id, user_id, token_hash, prev_token_hash, prev_valid_until, key_version, generation, label, created_at, last_used_at, rotated_at, expires_at, revoked_at, revoked_reason, fail_count, fail_window_start, label_ct FROM trusted_devices__f1012b_old;
DROP TABLE trusted_devices__f1012b_old;
CREATE INDEX idx_trusted_devices_user ON trusted_devices(user_id, revoked_at);
CREATE TRIGGER trusted_devices_owner_immutable BEFORE UPDATE OF user_id ON trusted_devices
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;
CREATE TRIGGER trusted_devices_dual_write_insert BEFORE INSERT ON trusted_devices
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.label_ct IS NOT NULL
       ELSE (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (COALESCE(NEW.label, '') = '') <> (NEW.label_ct IS NULL))
         OR ((NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.label IS NOT NULL AND NEW.label <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER trusted_devices_dual_write_update BEFORE UPDATE ON trusted_devices
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.label_ct IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct)
       ELSE (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (COALESCE(NEW.label, '') = '' AND NEW.label_ct IS NOT NULL AND (NEW.label_ct IS NOT OLD.label_ct OR (NEW.label IS NOT OLD.label COLLATE BINARY))))
         OR (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (NOT (COALESCE(NEW.label, '') = '') AND (NEW.label IS NOT OLD.label COLLATE BINARY) AND (NEW.label_ct IS NULL OR NEW.label_ct IS OLD.label_ct)))
         OR ((NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.label IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct)))
         OR (OLD.label IS NULL AND OLD.label_ct IS NOT NULL AND NEW.label_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.label IS NOT NULL AND NEW.label <> '' AND NEW.label IS NOT OLD.label COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step messages
ALTER TABLE messages RENAME TO messages__f1012b_old;
CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content         TEXT,
  metadata        TEXT NOT NULL DEFAULT '{}',
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, seq INTEGER, content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (content IS NOT NULL OR content_ct IS NOT NULL)
);
INSERT INTO messages (rowid, id, conversation_id, role, content, metadata, created_at, user_id, seq, content_ct) SELECT rowid, id, conversation_id, role, content, metadata, created_at, user_id, seq, content_ct FROM messages__f1012b_old;
DROP TABLE messages__f1012b_old;
CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);
CREATE INDEX idx_messages_owner ON messages(user_id, conversation_id, created_at);
CREATE UNIQUE INDEX idx_messages_conversation_seq ON messages(conversation_id, seq) WHERE seq IS NOT NULL;
CREATE TRIGGER messages_same_owner_insert BEFORE INSERT ON messages
WHEN NEW.user_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;
CREATE TRIGGER messages_owner_immutable BEFORE UPDATE OF user_id, conversation_id ON messages
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.conversation_id IS NOT OLD.conversation_id
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;
CREATE TRIGGER messages_seq_next BEFORE INSERT ON messages
WHEN NEW.seq IS NOT NULL
  AND NEW.seq IS NOT (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'sequence_conflict'); END;
CREATE TRIGGER messages_seq_assign AFTER INSERT ON messages
WHEN NEW.seq IS NULL
BEGIN
  UPDATE messages SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = NEW.conversation_id) WHERE id = NEW.id;
END;
CREATE TRIGGER messages_seq_immutable BEFORE UPDATE OF seq ON messages
WHEN OLD.seq IS NOT NULL AND NEW.seq IS NOT OLD.seq
BEGIN SELECT RAISE(ABORT, 'sequence_immutable'); END;
CREATE TRIGGER messages_dual_write_insert BEFORE INSERT ON messages
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER messages_dual_write_update BEFORE UPDATE ON messages
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY))))
         OR (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct)))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.content IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)))
         OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '' AND NEW.content IS NOT OLD.content COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step user_preferences
ALTER TABLE user_preferences RENAME TO user_preferences__f1012b_old;
CREATE TABLE user_preferences (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text       TEXT,
  created_at TEXT NOT NULL
, text_ct TEXT CHECK (text_ct IS NULL OR text_ct LIKE 'enc:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (text IS NOT NULL OR text_ct IS NOT NULL)
);
INSERT INTO user_preferences (rowid, id, user_id, text, created_at, text_ct) SELECT rowid, id, user_id, text, created_at, text_ct FROM user_preferences__f1012b_old;
DROP TABLE user_preferences__f1012b_old;
CREATE INDEX idx_user_preferences_user ON user_preferences(user_id, created_at);
CREATE TRIGGER user_preferences_owner_immutable BEFORE UPDATE OF user_id ON user_preferences
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;
CREATE TRIGGER user_preferences_dual_write_insert BEFORE INSERT ON user_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.text_ct IS NOT NULL
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '') <> (NEW.text_ct IS NULL))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER user_preferences_dual_write_update BEFORE UPDATE ON user_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '' AND NEW.text_ct IS NOT NULL AND (NEW.text_ct IS NOT OLD.text_ct OR (NEW.text IS NOT OLD.text COLLATE BINARY))))
         OR (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT (COALESCE(NEW.text, '') = '') AND (NEW.text IS NOT OLD.text COLLATE BINARY) AND (NEW.text_ct IS NULL OR NEW.text_ct IS OLD.text_ct)))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.text IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)))
         OR (OLD.text IS NULL AND OLD.text_ct IS NOT NULL AND NEW.text_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '' AND NEW.text IS NOT OLD.text COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step personality_settings
ALTER TABLE personality_settings RENAME TO personality_settings__f1012b_old;
CREATE TABLE personality_settings (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings   TEXT,
  revision   INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
, settings_ct TEXT CHECK (settings_ct IS NULL OR settings_ct LIKE 'enc:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (settings IS NOT NULL OR settings_ct IS NOT NULL)
);
INSERT INTO personality_settings (rowid, user_id, settings, revision, updated_at, settings_ct) SELECT rowid, user_id, settings, revision, updated_at, settings_ct FROM personality_settings__f1012b_old;
DROP TABLE personality_settings__f1012b_old;
CREATE TRIGGER personality_settings_owner_immutable BEFORE UPDATE OF user_id ON personality_settings
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;
CREATE TRIGGER personality_settings_dual_write_insert BEFORE INSERT ON personality_settings
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.settings_ct IS NOT NULL
       ELSE (NOT (NEW.settings IS NULL AND NEW.settings_ct IS NOT NULL) AND (COALESCE(NEW.settings, '') = '') <> (NEW.settings_ct IS NULL))
         OR ((NEW.settings IS NULL AND NEW.settings_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.settings IS NOT NULL AND NEW.settings <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER personality_settings_dual_write_update BEFORE UPDATE ON personality_settings
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.settings_ct IS NOT NULL AND NEW.settings_ct IS NOT OLD.settings_ct)
       ELSE (NOT (NEW.settings IS NULL AND NEW.settings_ct IS NOT NULL) AND (COALESCE(NEW.settings, '') = '' AND NEW.settings_ct IS NOT NULL AND (NEW.settings_ct IS NOT OLD.settings_ct OR (NEW.settings IS NOT OLD.settings COLLATE BINARY))))
         OR (NOT (NEW.settings IS NULL AND NEW.settings_ct IS NOT NULL) AND (NOT (COALESCE(NEW.settings, '') = '') AND (NEW.settings IS NOT OLD.settings COLLATE BINARY) AND (NEW.settings_ct IS NULL OR NEW.settings_ct IS OLD.settings_ct)))
         OR ((NEW.settings IS NULL AND NEW.settings_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.settings IS NOT NULL AND NEW.settings_ct IS NOT OLD.settings_ct)))
         OR (OLD.settings IS NULL AND OLD.settings_ct IS NOT NULL AND NEW.settings_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.settings IS NOT NULL AND NEW.settings <> '' AND NEW.settings IS NOT OLD.settings COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step notification_preferences
ALTER TABLE notification_preferences RENAME TO notification_preferences__f1012b_old;
CREATE TABLE notification_preferences (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  preferences TEXT,
  version     INTEGER NOT NULL CHECK (version >= 1),
  updated_at  TEXT NOT NULL
, preferences_ct TEXT CHECK (preferences_ct IS NULL OR preferences_ct LIKE 'enc:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (preferences IS NOT NULL OR preferences_ct IS NOT NULL)
);
INSERT INTO notification_preferences (rowid, user_id, preferences, version, updated_at, preferences_ct) SELECT rowid, user_id, preferences, version, updated_at, preferences_ct FROM notification_preferences__f1012b_old;
DROP TABLE notification_preferences__f1012b_old;
CREATE TRIGGER notification_preferences_owner_only BEFORE INSERT ON notification_preferences
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER notification_preferences_dual_write_insert BEFORE INSERT ON notification_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.preferences_ct IS NOT NULL
       ELSE (NOT (NEW.preferences IS NULL AND NEW.preferences_ct IS NOT NULL) AND (COALESCE(NEW.preferences, '') = '') <> (NEW.preferences_ct IS NULL))
         OR ((NEW.preferences IS NULL AND NEW.preferences_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.preferences IS NOT NULL AND NEW.preferences <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER notification_preferences_dual_write_update BEFORE UPDATE ON notification_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.preferences_ct IS NOT NULL AND NEW.preferences_ct IS NOT OLD.preferences_ct)
       ELSE (NOT (NEW.preferences IS NULL AND NEW.preferences_ct IS NOT NULL) AND (COALESCE(NEW.preferences, '') = '' AND NEW.preferences_ct IS NOT NULL AND (NEW.preferences_ct IS NOT OLD.preferences_ct OR (NEW.preferences IS NOT OLD.preferences COLLATE BINARY))))
         OR (NOT (NEW.preferences IS NULL AND NEW.preferences_ct IS NOT NULL) AND (NOT (COALESCE(NEW.preferences, '') = '') AND (NEW.preferences IS NOT OLD.preferences COLLATE BINARY) AND (NEW.preferences_ct IS NULL OR NEW.preferences_ct IS OLD.preferences_ct)))
         OR ((NEW.preferences IS NULL AND NEW.preferences_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.preferences IS NOT NULL AND NEW.preferences_ct IS NOT OLD.preferences_ct)))
         OR (OLD.preferences IS NULL AND OLD.preferences_ct IS NOT NULL AND NEW.preferences_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.preferences IS NOT NULL AND NEW.preferences <> '' AND NEW.preferences IS NOT OLD.preferences COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step memories
ALTER TABLE memories RENAME TO memories__f1012b_old;
CREATE TABLE memories (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL DEFAULT 'fact',
  content           TEXT,
  source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  metadata          TEXT DEFAULT '{}',
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at        TEXT
, status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1, excluded INTEGER NOT NULL DEFAULT 0, subject TEXT, attribute TEXT, search_text TEXT DEFAULT '', last_claim TEXT, erased_at TEXT, content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%'), subject_ct TEXT CHECK (subject_ct IS NULL OR subject_ct LIKE 'enc:v1:%'), attribute_ct TEXT CHECK (attribute_ct IS NULL OR attribute_ct LIKE 'enc:v1:%'), metadata_ct TEXT CHECK (metadata_ct IS NULL OR metadata_ct LIKE 'enc:v1:%'), subject_mac TEXT CHECK (subject_mac IS NULL OR subject_mac LIKE 'hmac:v1:%'), attribute_mac TEXT CHECK (attribute_mac IS NULL OR attribute_mac LIKE 'hmac:v1:%'), content_mac TEXT CHECK (content_mac IS NULL OR content_mac LIKE 'hmac:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (content IS NOT NULL OR content_ct IS NOT NULL),
  CHECK (metadata IS NOT NULL OR metadata_ct IS NOT NULL),
  CHECK (search_text IS NOT NULL OR (content IS NULL AND content_ct IS NOT NULL))
);
INSERT INTO memories (rowid, id, user_id, kind, content, source_message_id, metadata, created_at, updated_at, deleted_at, status, version, excluded, subject, attribute, search_text, last_claim, erased_at, content_ct, subject_ct, attribute_ct, metadata_ct, subject_mac, attribute_mac, content_mac) SELECT rowid, id, user_id, kind, content, source_message_id, metadata, created_at, updated_at, deleted_at, status, version, excluded, subject, attribute, search_text, last_claim, erased_at, content_ct, subject_ct, attribute_ct, metadata_ct, subject_mac, attribute_mac, content_mac FROM memories__f1012b_old;
DROP TABLE memories__f1012b_old;
CREATE INDEX idx_memories_user ON memories(user_id, kind);
CREATE INDEX idx_memories_owner_status ON memories(user_id, status, updated_at);
CREATE INDEX idx_memories_key ON memories(user_id, subject, attribute);
CREATE INDEX idx_memories_key_mac ON memories(user_id, subject_mac, attribute_mac);
CREATE TRIGGER memories_same_owner_insert BEFORE INSERT ON memories
WHEN NEW.source_message_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;
CREATE TRIGGER memories_same_owner_update BEFORE UPDATE OF user_id, source_message_id ON memories
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;
CREATE TRIGGER memories_owner_only BEFORE INSERT ON memories
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER memories_valid_insert BEFORE INSERT ON memories
WHEN NEW.kind NOT IN ('fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson')
  OR NEW.status NOT IN ('candidate', 'active')
  OR NEW.version IS NOT 1 OR NEW.excluded NOT IN (0, 1) OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_memory'); END;
CREATE TRIGGER memories_no_delete BEFORE DELETE ON memories
BEGIN SELECT RAISE(ABORT, 'memory_tombstone_required'); END;
CREATE TRIGGER memories_dual_write_insert BEFORE INSERT ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.subject_ct IS NOT NULL OR NEW.attribute_ct IS NOT NULL OR NEW.metadata_ct IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '')
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (COALESCE(NEW.subject, '') = '') <> (NEW.subject_ct IS NULL))
         OR ((NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.subject IS NOT NULL AND NEW.subject <> '')
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (COALESCE(NEW.attribute, '') = '') <> (NEW.attribute_ct IS NULL))
         OR ((NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.attribute IS NOT NULL AND NEW.attribute <> '')
         OR (NOT (NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL) AND (COALESCE(NEW.metadata, '') = '') <> (NEW.metadata_ct IS NULL))
         OR ((NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.metadata IS NOT NULL AND NEW.metadata <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER memories_dual_write_update BEFORE UPDATE ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.subject_ct IS NOT NULL AND NEW.subject_ct IS NOT OLD.subject_ct) OR (NEW.attribute_ct IS NOT NULL AND NEW.attribute_ct IS NOT OLD.attribute_ct) OR (NEW.metadata_ct IS NOT NULL AND NEW.metadata_ct IS NOT OLD.metadata_ct)
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct)))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.content IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.version IS NOT OLD.version AND NEW.content_ct IS OLD.content_ct)))
         OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '' AND NEW.content IS NOT OLD.content COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (COALESCE(NEW.subject, '') = '' AND NEW.subject_ct IS NOT NULL AND (NEW.subject_ct IS NOT OLD.subject_ct OR (NEW.subject IS NOT OLD.subject COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (NOT (COALESCE(NEW.subject, '') = '') AND (NEW.subject IS NOT OLD.subject COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.subject_ct IS NULL OR NEW.subject_ct IS OLD.subject_ct)))
         OR ((NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.subject IS NOT NULL AND NEW.subject_ct IS NOT OLD.subject_ct) OR (NEW.version IS NOT OLD.version AND NEW.subject_ct IS OLD.subject_ct)))
         OR (OLD.subject IS NULL AND OLD.subject_ct IS NOT NULL AND NEW.subject_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.subject IS NOT NULL AND NEW.subject <> '' AND NEW.subject IS NOT OLD.subject COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (COALESCE(NEW.attribute, '') = '' AND NEW.attribute_ct IS NOT NULL AND (NEW.attribute_ct IS NOT OLD.attribute_ct OR (NEW.attribute IS NOT OLD.attribute COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (NOT (COALESCE(NEW.attribute, '') = '') AND (NEW.attribute IS NOT OLD.attribute COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.attribute_ct IS NULL OR NEW.attribute_ct IS OLD.attribute_ct)))
         OR ((NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.attribute IS NOT NULL AND NEW.attribute_ct IS NOT OLD.attribute_ct) OR (NEW.version IS NOT OLD.version AND NEW.attribute_ct IS OLD.attribute_ct)))
         OR (OLD.attribute IS NULL AND OLD.attribute_ct IS NOT NULL AND NEW.attribute_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.attribute IS NOT NULL AND NEW.attribute <> '' AND NEW.attribute IS NOT OLD.attribute COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL) AND (COALESCE(NEW.metadata, '') = '' AND NEW.metadata_ct IS NOT NULL AND (NEW.metadata_ct IS NOT OLD.metadata_ct OR (NEW.metadata IS NOT OLD.metadata COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL) AND (NOT (COALESCE(NEW.metadata, '') = '') AND (NEW.metadata IS NOT OLD.metadata COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.metadata_ct IS NULL OR NEW.metadata_ct IS OLD.metadata_ct)))
         OR ((NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.metadata IS NOT NULL AND NEW.metadata_ct IS NOT OLD.metadata_ct) OR (NEW.version IS NOT OLD.version AND NEW.metadata_ct IS OLD.metadata_ct)))
         OR (OLD.metadata IS NULL AND OLD.metadata_ct IS NOT NULL AND NEW.metadata_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.metadata IS NOT NULL AND NEW.metadata <> '' AND NEW.metadata IS NOT OLD.metadata COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER memories_keyed_hash_insert BEFORE INSERT ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_mac IS NOT NULL OR NEW.subject_mac IS NOT NULL OR NEW.attribute_mac IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.search_text, '') = '') <> (NEW.content_mac IS NULL))
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (COALESCE(NEW.subject, '') = '') <> (NEW.subject_mac IS NULL))
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (COALESCE(NEW.attribute, '') = '') <> (NEW.attribute_mac IS NULL))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER memories_keyed_hash_update BEFORE UPDATE ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_mac IS NOT NULL AND NEW.content_mac IS NOT OLD.content_mac) OR (NEW.subject_mac IS NOT NULL AND NEW.subject_mac IS NOT OLD.subject_mac) OR (NEW.attribute_mac IS NOT NULL AND NEW.attribute_mac IS NOT OLD.attribute_mac)
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND ((COALESCE(NEW.search_text, '') = '') AND NEW.content_mac IS NOT NULL AND (NEW.content_mac IS NOT OLD.content_mac OR (NEW.search_text IS NOT OLD.search_text COLLATE BINARY))))
         OR (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT (COALESCE(NEW.search_text, '') = '') AND (NEW.search_text IS NOT OLD.search_text COLLATE BINARY) AND (NEW.content_mac IS NULL OR NEW.content_mac IS OLD.content_mac)))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT (OLD.content IS NULL AND OLD.content_ct IS NOT NULL) AND NEW.content_mac IS NOT OLD.content_mac)
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND ((COALESCE(NEW.subject, '') = '') AND NEW.subject_mac IS NOT NULL AND (NEW.subject_mac IS NOT OLD.subject_mac OR (NEW.subject IS NOT OLD.subject COLLATE BINARY))))
         OR (NOT (NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND (NOT (COALESCE(NEW.subject, '') = '') AND (NEW.subject IS NOT OLD.subject COLLATE BINARY) AND (NEW.subject_mac IS NULL OR NEW.subject_mac IS OLD.subject_mac)))
         OR ((NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL) AND NOT (OLD.subject IS NULL AND OLD.subject_ct IS NOT NULL) AND NEW.subject_mac IS NOT OLD.subject_mac)
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND ((COALESCE(NEW.attribute, '') = '') AND NEW.attribute_mac IS NOT NULL AND (NEW.attribute_mac IS NOT OLD.attribute_mac OR (NEW.attribute IS NOT OLD.attribute COLLATE BINARY))))
         OR (NOT (NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND (NOT (COALESCE(NEW.attribute, '') = '') AND (NEW.attribute IS NOT OLD.attribute COLLATE BINARY) AND (NEW.attribute_mac IS NULL OR NEW.attribute_mac IS OLD.attribute_mac)))
         OR ((NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL) AND NOT (OLD.attribute IS NULL AND OLD.attribute_ct IS NOT NULL) AND NEW.attribute_mac IS NOT OLD.attribute_mac)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER memories_valid_update BEFORE UPDATE ON memories
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.kind IS OLD.kind AND ((NEW.content IS OLD.content AND NOT (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)) OR (OLD.content IS NOT NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND NEW.content_ct IS OLD.content_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.source_message_id IS OLD.source_message_id AND ((NEW.metadata IS OLD.metadata AND NOT (OLD.metadata IS NULL AND OLD.metadata_ct IS NOT NULL AND NEW.metadata_ct IS NOT OLD.metadata_ct)) OR (OLD.metadata IS NOT NULL AND NEW.metadata IS NULL AND NEW.metadata_ct IS NOT NULL AND NEW.metadata_ct IS OLD.metadata_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.deleted_at IS OLD.deleted_at AND NEW.status IS OLD.status AND NEW.version IS OLD.version AND NEW.excluded IS OLD.excluded AND ((NEW.subject IS OLD.subject AND NOT (OLD.subject IS NULL AND OLD.subject_ct IS NOT NULL AND NEW.subject_ct IS NOT OLD.subject_ct)) OR (OLD.subject IS NOT NULL AND NEW.subject IS NULL AND NEW.subject_ct IS NOT NULL AND NEW.subject_ct IS OLD.subject_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.attribute IS OLD.attribute AND NOT (OLD.attribute IS NULL AND OLD.attribute_ct IS NOT NULL AND NEW.attribute_ct IS NOT OLD.attribute_ct)) OR (OLD.attribute IS NOT NULL AND NEW.attribute IS NULL AND NEW.attribute_ct IS NOT NULL AND NEW.attribute_ct IS OLD.attribute_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.search_text IS OLD.search_text) OR (OLD.search_text IS NOT NULL AND NEW.search_text IS NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.last_claim IS OLD.last_claim AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.status IN ('rejected', 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.kind NOT IN ('fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson')
  OR NEW.excluded NOT IN (0, 1)
  OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
  OR (NEW.status IS NOT OLD.status AND NOT (
       (OLD.status = 'candidate' AND NEW.status IN ('active', 'rejected', 'deleted'))
    OR (OLD.status IN ('active', 'outdated', 'disputed') AND NEW.status IN ('active', 'outdated', 'disputed', 'deleted'))
  ))
  OR (NEW.status IN ('rejected', 'deleted') AND ((NEW.content IS NOT '' OR NEW.content_ct IS NOT NULL) OR NEW.search_text IS NOT '' OR NEW.erased_at IS NULL)))
BEGIN SELECT RAISE(ABORT, 'invalid_memory_change'); END;

-- evie:step memory_versions
ALTER TABLE memory_versions RENAME TO memory_versions__f1012b_old;
CREATE TABLE memory_versions (
  id                      TEXT PRIMARY KEY,
  memory_id               TEXT NOT NULL REFERENCES memories(id),
  user_id                 TEXT NOT NULL REFERENCES users(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  content                 TEXT,
  -- The F3 evidence classification (apps/api/src/assistant/evidence.ts): validated in code by claimSchema.
  evidence_kind           TEXT NOT NULL CHECK (evidence_kind IN ('owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption')),
  confidence              TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high', 'verified')),
  source_type             TEXT CHECK (source_type IS NULL OR source_type IN ('owner', 'document', 'conversation')),
  source_ref              TEXT,
  source_conversation_id  TEXT,
  source_message_id       TEXT,
  basis                   TEXT NOT NULL DEFAULT '[]',
  event_time              TEXT,
  event_precision         TEXT CHECK (event_precision IS NULL OR event_precision IN ('instant', 'day', 'month', 'year', 'approximate')),
  recorded_at             TEXT NOT NULL,
  change                  TEXT NOT NULL CHECK (change IN ('created', 'captured', 'corrected', 'legacy')),
  reason                  TEXT,
  created_at              TEXT NOT NULL,
  erased_at               TEXT, content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%'), source_ref_ct TEXT CHECK (source_ref_ct IS NULL OR source_ref_ct LIKE 'enc:v1:%'), reason_ct TEXT CHECK (reason_ct IS NULL OR reason_ct LIKE 'enc:v1:%'),
  UNIQUE (memory_id, version),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (content IS NOT NULL OR content_ct IS NOT NULL)
);
INSERT INTO memory_versions (rowid, id, memory_id, user_id, version, content, evidence_kind, confidence, source_type, source_ref, source_conversation_id, source_message_id, basis, event_time, event_precision, recorded_at, change, reason, created_at, erased_at, content_ct, source_ref_ct, reason_ct) SELECT rowid, id, memory_id, user_id, version, content, evidence_kind, confidence, source_type, source_ref, source_conversation_id, source_message_id, basis, event_time, event_precision, recorded_at, change, reason, created_at, erased_at, content_ct, source_ref_ct, reason_ct FROM memory_versions__f1012b_old;
DROP TABLE memory_versions__f1012b_old;
CREATE INDEX idx_memory_versions_owner ON memory_versions(user_id, memory_id, version);
CREATE TRIGGER memory_versions_insert BEFORE INSERT ON memory_versions
WHEN NOT EXISTS (SELECT 1 FROM memories WHERE id = NEW.memory_id AND user_id = NEW.user_id)
  OR NEW.version IS NOT (SELECT COALESCE(MAX(version), 0) + 1 FROM memory_versions WHERE memory_id = NEW.memory_id)
  OR NEW.erased_at IS NOT NULL
  OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id))
  OR (NEW.source_conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.source_conversation_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'invalid_memory_version'); END;
CREATE TRIGGER memory_versions_append_only BEFORE UPDATE ON memory_versions
WHEN OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.memory_id IS NOT OLD.memory_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence
  OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.event_time IS NOT OLD.event_time OR NEW.event_precision IS NOT OLD.event_precision
  OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.change IS NOT OLD.change OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.source_message_id IS NOT OLD.source_message_id AND NEW.source_message_id IS NOT NULL)
  OR (NEW.source_conversation_id IS NOT OLD.source_conversation_id AND NEW.source_conversation_id IS NOT NULL)
  OR (NEW.erased_at IS NOT NULL AND ((NEW.content IS NOT '' OR NEW.content_ct IS NOT NULL) OR (NEW.source_ref IS NOT NULL OR NEW.source_ref_ct IS NOT NULL) OR (NEW.reason IS NOT NULL OR NEW.reason_ct IS NOT NULL)))
  OR (NEW.erased_at IS NULL AND (((NEW.content IS NOT OLD.content AND NOT (OLD.content IS NOT NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND NEW.content_ct IS OLD.content_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)) OR ((NEW.source_ref IS NOT OLD.source_ref AND NOT (OLD.source_ref IS NOT NULL AND NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS OLD.source_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)) OR ((NEW.reason IS NOT OLD.reason AND NOT (OLD.reason IS NOT NULL AND NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL AND NEW.reason_ct IS OLD.reason_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.reason IS NULL AND OLD.reason_ct IS NOT NULL AND NEW.reason_ct IS NOT OLD.reason_ct))))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER memory_versions_no_delete BEFORE DELETE ON memory_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER memory_versions_dual_write_insert BEFORE INSERT ON memory_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL OR NEW.reason_ct IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '')
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '')
         OR (NOT (NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL) AND (COALESCE(NEW.reason, '') = '') <> (NEW.reason_ct IS NULL))
         OR ((NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.reason IS NOT NULL AND NEW.reason <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER memory_versions_dual_write_update BEFORE UPDATE ON memory_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct) OR (NEW.reason_ct IS NOT NULL AND NEW.reason_ct IS NOT OLD.reason_ct)
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct)))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.content IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.version IS NOT OLD.version AND NEW.content_ct IS OLD.content_ct)))
         OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '' AND NEW.content IS NOT OLD.content COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct)))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.source_ref IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct) OR (NEW.version IS NOT OLD.version AND NEW.source_ref_ct IS OLD.source_ref_ct)))
         OR (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '' AND NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL) AND (COALESCE(NEW.reason, '') = '' AND NEW.reason_ct IS NOT NULL AND (NEW.reason_ct IS NOT OLD.reason_ct OR (NEW.reason IS NOT OLD.reason COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL) AND (NOT (COALESCE(NEW.reason, '') = '') AND (NEW.reason IS NOT OLD.reason COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.reason_ct IS NULL OR NEW.reason_ct IS OLD.reason_ct)))
         OR ((NEW.reason IS NULL AND NEW.reason_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.reason IS NOT NULL AND NEW.reason_ct IS NOT OLD.reason_ct) OR (NEW.version IS NOT OLD.version AND NEW.reason_ct IS OLD.reason_ct)))
         OR (OLD.reason IS NULL AND OLD.reason_ct IS NOT NULL AND NEW.reason_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.reason IS NOT NULL AND NEW.reason <> '' AND NEW.reason IS NOT OLD.reason COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step life_entities
ALTER TABLE life_entities RENAME TO life_entities__f1012b_old;
CREATE TABLE life_entities (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  type        TEXT NOT NULL CHECK (type IN ('person', 'place', 'event', 'experience', 'project', 'goal', 'milestone', 'decision', 'preference', 'belief')),
  title       TEXT,
  search_text TEXT,
  status      TEXT NOT NULL CHECK (status IN ('active', 'outdated', 'disputed', 'deleted')),
  version     INTEGER NOT NULL CHECK (version >= 1),
  excluded    INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  erased_at   TEXT
, title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (title IS NOT NULL OR title_ct IS NOT NULL),
  CHECK (search_text IS NOT NULL OR (title IS NULL AND title_ct IS NOT NULL))
);
INSERT INTO life_entities (rowid, id, user_id, type, title, search_text, status, version, excluded, last_claim, created_at, updated_at, erased_at, title_ct) SELECT rowid, id, user_id, type, title, search_text, status, version, excluded, last_claim, created_at, updated_at, erased_at, title_ct FROM life_entities__f1012b_old;
DROP TABLE life_entities__f1012b_old;
CREATE INDEX idx_life_entities_owner ON life_entities(user_id, type, status);
CREATE TRIGGER life_entities_owner_only BEFORE INSERT ON life_entities
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active' OR NEW.version IS NOT 1 OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_life_record'); END;
CREATE TRIGGER life_entities_change BEFORE UPDATE ON life_entities
WHEN OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.type IS NOT OLD.type OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
  OR (NEW.status = 'deleted' AND ((NEW.title IS NOT '' OR NEW.title_ct IS NOT NULL) OR NEW.search_text IS NOT '' OR NEW.erased_at IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_life_change'); END;
CREATE TRIGGER life_entities_no_delete BEFORE DELETE ON life_entities
BEGIN SELECT RAISE(ABORT, 'life_tombstone_required'); END;
CREATE TRIGGER life_entities_dual_write_insert BEFORE INSERT ON life_entities
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER life_entities_dual_write_update BEFORE UPDATE ON life_entities
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.version IS NOT OLD.version AND NEW.title_ct IS OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step life_entity_versions
ALTER TABLE life_entity_versions RENAME TO life_entity_versions__f1012b_old;
CREATE TABLE life_entity_versions (
  id                      TEXT PRIMARY KEY,
  entity_id               TEXT NOT NULL REFERENCES life_entities(id),
  user_id                 TEXT NOT NULL REFERENCES users(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  title                   TEXT,
  -- Type-specific structured details (goal horizon/state/target, decision options/reasoning/outcome, ...), JSON.
  details                 TEXT DEFAULT '{}',
  -- Owner text for this change: progress note, outcome, reason for a correction or a change of mind.
  note                    TEXT,
  evidence_kind           TEXT NOT NULL CHECK (evidence_kind IN ('owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption')),
  confidence              TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high', 'verified')),
  source_type             TEXT CHECK (source_type IS NULL OR source_type IN ('owner', 'document', 'conversation')),
  source_ref              TEXT,
  basis                   TEXT NOT NULL DEFAULT '[]',
  -- When it happened or became true; NULL = unknown. Never filled in by the system.
  effective_time          TEXT,
  effective_precision     TEXT CHECK (effective_precision IS NULL OR effective_precision IN ('instant', 'day', 'month', 'year', 'approximate')),
  end_time                TEXT,
  recorded_at             TEXT NOT NULL,
  change                  TEXT NOT NULL CHECK (change IN ('created', 'corrected', 'progress', 'state', 'outcome', 'evolved')),
  created_at              TEXT NOT NULL,
  erased_at               TEXT, title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%'), details_ct TEXT CHECK (details_ct IS NULL OR details_ct LIKE 'enc:v1:%'), note_ct TEXT CHECK (note_ct IS NULL OR note_ct LIKE 'enc:v1:%'), source_ref_ct TEXT CHECK (source_ref_ct IS NULL OR source_ref_ct LIKE 'enc:v1:%'),
  UNIQUE (entity_id, version),
  CHECK ((effective_time IS NULL) = (effective_precision IS NULL)),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (title IS NOT NULL OR title_ct IS NOT NULL),
  CHECK (details IS NOT NULL OR details_ct IS NOT NULL)
);
INSERT INTO life_entity_versions (rowid, id, entity_id, user_id, version, title, details, note, evidence_kind, confidence, source_type, source_ref, basis, effective_time, effective_precision, end_time, recorded_at, change, created_at, erased_at, title_ct, details_ct, note_ct, source_ref_ct) SELECT rowid, id, entity_id, user_id, version, title, details, note, evidence_kind, confidence, source_type, source_ref, basis, effective_time, effective_precision, end_time, recorded_at, change, created_at, erased_at, title_ct, details_ct, note_ct, source_ref_ct FROM life_entity_versions__f1012b_old;
DROP TABLE life_entity_versions__f1012b_old;
CREATE INDEX idx_life_versions_owner ON life_entity_versions(user_id, entity_id, version);
CREATE TRIGGER life_versions_insert BEFORE INSERT ON life_entity_versions
WHEN NOT EXISTS (SELECT 1 FROM life_entities WHERE id = NEW.entity_id AND user_id = NEW.user_id AND status <> 'deleted')
  OR NEW.version IS NOT (SELECT COALESCE(MAX(version), 0) + 1 FROM life_entity_versions WHERE entity_id = NEW.entity_id)
  OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_life_version'); END;
CREATE TRIGGER life_versions_no_delete BEFORE DELETE ON life_entity_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER life_versions_append_only BEFORE UPDATE ON life_entity_versions
WHEN NOT (NEW.id IS OLD.id AND NEW.entity_id IS OLD.entity_id AND NEW.user_id IS OLD.user_id AND NEW.version IS OLD.version AND ((NEW.title IS OLD.title AND NOT (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)) OR (OLD.title IS NOT NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.title_ct IS OLD.title_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.details IS OLD.details AND NOT (OLD.details IS NULL AND OLD.details_ct IS NOT NULL AND NEW.details_ct IS NOT OLD.details_ct)) OR (OLD.details IS NOT NULL AND NEW.details IS NULL AND NEW.details_ct IS NOT NULL AND NEW.details_ct IS OLD.details_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.note IS OLD.note AND NOT (OLD.note IS NULL AND OLD.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct)) OR (OLD.note IS NOT NULL AND NEW.note IS NULL AND NEW.note_ct IS NOT NULL AND NEW.note_ct IS OLD.note_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.evidence_kind IS OLD.evidence_kind AND NEW.confidence IS OLD.confidence AND NEW.source_type IS OLD.source_type AND ((NEW.source_ref IS OLD.source_ref AND NOT (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)) OR (OLD.source_ref IS NOT NULL AND NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS OLD.source_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.basis IS OLD.basis AND NEW.effective_time IS OLD.effective_time AND NEW.effective_precision IS OLD.effective_precision AND NEW.end_time IS OLD.end_time AND NEW.recorded_at IS OLD.recorded_at AND NEW.change IS OLD.change AND NEW.created_at IS OLD.created_at AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.entity_id IS NOT OLD.entity_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.effective_time IS NOT OLD.effective_time OR NEW.effective_precision IS NOT OLD.effective_precision OR NEW.end_time IS NOT OLD.end_time
  OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.change IS NOT OLD.change OR NEW.created_at IS NOT OLD.created_at
  OR NEW.erased_at IS NULL
  OR (NEW.title IS NOT '' OR NEW.title_ct IS NOT NULL) OR NEW.details IS NOT '{}' OR (NEW.note IS NOT NULL OR NEW.note_ct IS NOT NULL) OR (NEW.source_ref IS NOT NULL OR NEW.source_ref_ct IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER life_entity_versions_dual_write_insert BEFORE INSERT ON life_entity_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL OR NEW.details_ct IS NOT NULL OR NEW.note_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
         OR (NOT (NEW.details IS NULL AND NEW.details_ct IS NOT NULL) AND (COALESCE(NEW.details, '') = '') <> (NEW.details_ct IS NULL))
         OR ((NEW.details IS NULL AND NEW.details_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.details IS NOT NULL AND NEW.details <> '')
         OR (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (COALESCE(NEW.note, '') = '') <> (NEW.note_ct IS NULL))
         OR ((NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.note IS NOT NULL AND NEW.note <> '')
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER life_entity_versions_dual_write_update BEFORE UPDATE ON life_entity_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.details_ct IS NOT NULL AND NEW.details_ct IS NOT OLD.details_ct) OR (NEW.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.version IS NOT OLD.version AND NEW.title_ct IS OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.details IS NULL AND NEW.details_ct IS NOT NULL) AND (COALESCE(NEW.details, '') = '' AND NEW.details_ct IS NOT NULL AND (NEW.details_ct IS NOT OLD.details_ct OR (NEW.details IS NOT OLD.details COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.details IS NULL AND NEW.details_ct IS NOT NULL) AND (NOT (COALESCE(NEW.details, '') = '') AND (NEW.details IS NOT OLD.details COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.details_ct IS NULL OR NEW.details_ct IS OLD.details_ct)))
         OR ((NEW.details IS NULL AND NEW.details_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.details IS NOT NULL AND NEW.details_ct IS NOT OLD.details_ct) OR (NEW.version IS NOT OLD.version AND NEW.details_ct IS OLD.details_ct)))
         OR (OLD.details IS NULL AND OLD.details_ct IS NOT NULL AND NEW.details_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.details IS NOT NULL AND NEW.details <> '' AND NEW.details IS NOT OLD.details COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (COALESCE(NEW.note, '') = '' AND NEW.note_ct IS NOT NULL AND (NEW.note_ct IS NOT OLD.note_ct OR (NEW.note IS NOT OLD.note COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (NOT (COALESCE(NEW.note, '') = '') AND (NEW.note IS NOT OLD.note COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.note_ct IS NULL OR NEW.note_ct IS OLD.note_ct)))
         OR ((NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.note IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct) OR (NEW.version IS NOT OLD.version AND NEW.note_ct IS OLD.note_ct)))
         OR (OLD.note IS NULL AND OLD.note_ct IS NOT NULL AND NEW.note_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.note IS NOT NULL AND NEW.note <> '' AND NEW.note IS NOT OLD.note COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct)))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.source_ref IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct) OR (NEW.version IS NOT OLD.version AND NEW.source_ref_ct IS OLD.source_ref_ct)))
         OR (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '' AND NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step integration_records
ALTER TABLE integration_records RENAME TO integration_records__f1012b_old;
CREATE TABLE integration_records (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id),
  connection_id  TEXT NOT NULL REFERENCES integration_connections(id),
  provider       TEXT NOT NULL CHECK (provider IN ('mock_calendar', 'mock_notes')),
  scope          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('event', 'note')),
  external_id    TEXT CHECK (external_id IS NULL OR length(external_id) BETWEEN 1 AND 200),
  title          TEXT,
  body           TEXT,
  occurred_at    TEXT,
  retrieved_at   TEXT NOT NULL,
  content_hash   TEXT CHECK (content_hash IS NULL OR length(content_hash) = 64),
  screening      TEXT NOT NULL CHECK (screening IN ('clean', 'quarantined')),
  screening_rule TEXT,
  supersedes     TEXT REFERENCES integration_records(id),
  status         TEXT NOT NULL CHECK (status IN ('available', 'superseded', 'deleted')),
  excluded       INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  memory_id      TEXT REFERENCES memories(id),
  import_claim   TEXT,
  last_claim     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  erased_at      TEXT, title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%'), body_ct TEXT CHECK (body_ct IS NULL OR body_ct LIKE 'enc:v1:%'), external_id_ct TEXT CHECK (external_id_ct IS NULL OR external_id_ct LIKE 'enc:v1:%'), external_id_mac TEXT CHECK (external_id_mac IS NULL OR external_id_mac LIKE 'hmac:v1:%'), content_mac TEXT CHECK (content_mac IS NULL OR content_mac LIKE 'hmac:v1:%'),
  CHECK ((status = 'deleted') = (erased_at IS NOT NULL)),
  CHECK (status <> 'deleted' OR (COALESCE(title, '') = '' AND COALESCE(body, '') = '' AND title_ct IS NULL AND body_ct IS NULL AND content_hash IS NULL AND occurred_at IS NULL)),
  CHECK (status = 'deleted' OR content_hash IS NOT NULL OR (content_mac IS NOT NULL AND title IS NULL AND title_ct IS NOT NULL)),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (external_id IS NOT NULL OR external_id_ct IS NOT NULL),
  CHECK (title IS NOT NULL OR title_ct IS NOT NULL),
  CHECK (body IS NOT NULL OR body_ct IS NOT NULL)
);
INSERT INTO integration_records (rowid, id, user_id, connection_id, provider, scope, kind, external_id, title, body, occurred_at, retrieved_at, content_hash, screening, screening_rule, supersedes, status, excluded, memory_id, import_claim, last_claim, created_at, updated_at, erased_at, title_ct, body_ct, external_id_ct, external_id_mac, content_mac) SELECT rowid, id, user_id, connection_id, provider, scope, kind, external_id, title, body, occurred_at, retrieved_at, content_hash, screening, screening_rule, supersedes, status, excluded, memory_id, import_claim, last_claim, created_at, updated_at, erased_at, title_ct, body_ct, external_id_ct, external_id_mac, content_mac FROM integration_records__f1012b_old;
DROP TABLE integration_records__f1012b_old;
CREATE UNIQUE INDEX idx_integration_records_version ON integration_records(user_id, provider, scope, external_id, content_hash) WHERE status <> 'deleted';
CREATE UNIQUE INDEX idx_integration_records_current ON integration_records(user_id, provider, scope, external_id) WHERE status = 'available';
CREATE INDEX idx_integration_records_owner ON integration_records(user_id, provider, scope, status);
CREATE UNIQUE INDEX idx_integration_records_version_mac ON integration_records(user_id, provider, scope, external_id_mac, content_mac)
  WHERE status <> 'deleted' AND external_id_mac IS NOT NULL AND content_mac IS NOT NULL;
CREATE UNIQUE INDEX idx_integration_records_current_mac ON integration_records(user_id, provider, scope, external_id_mac)
  WHERE status = 'available' AND external_id_mac IS NOT NULL;
CREATE INDEX idx_integration_records_identity_mac ON integration_records(user_id, external_id_mac) WHERE external_id_mac IS NOT NULL;
CREATE TRIGGER integration_records_new BEFORE INSERT ON integration_records
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM integration_connections WHERE id = NEW.connection_id AND user_id = NEW.user_id AND provider = NEW.provider AND status = 'connected')
  OR NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)
  OR NEW.status IS NOT 'available' OR NEW.erased_at IS NOT NULL OR NEW.memory_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_import'); END;
CREATE TRIGGER integration_records_no_delete BEFORE DELETE ON integration_records
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER integration_records_dual_write_insert BEFORE INSERT ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL OR NEW.body_ct IS NOT NULL OR NEW.external_id_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
         OR (NOT (NEW.body IS NULL AND NEW.body_ct IS NOT NULL) AND (COALESCE(NEW.body, '') = '') <> (NEW.body_ct IS NULL))
         OR ((NEW.body IS NULL AND NEW.body_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.body IS NOT NULL AND NEW.body <> '')
         OR (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (COALESCE(NEW.external_id, '') = '') <> (NEW.external_id_ct IS NULL))
         OR ((NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.external_id IS NOT NULL AND NEW.external_id <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER integration_records_dual_write_update BEFORE UPDATE ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.body_ct IS NOT NULL AND NEW.body_ct IS NOT OLD.body_ct) OR (NEW.external_id_ct IS NOT NULL AND NEW.external_id_ct IS NOT OLD.external_id_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (NEW.status = 'deleted'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (NEW.status = 'deleted'))
         OR (NOT (NEW.body IS NULL AND NEW.body_ct IS NOT NULL) AND (COALESCE(NEW.body, '') = '' AND NEW.body_ct IS NOT NULL AND (NEW.body_ct IS NOT OLD.body_ct OR (NEW.body IS NOT OLD.body COLLATE BINARY))))
         OR (NOT (NEW.body IS NULL AND NEW.body_ct IS NOT NULL) AND (NOT (COALESCE(NEW.body, '') = '') AND (NEW.body IS NOT OLD.body COLLATE BINARY) AND (NEW.body_ct IS NULL OR NEW.body_ct IS OLD.body_ct)))
         OR ((NEW.body IS NULL AND NEW.body_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.body IS NOT NULL AND NEW.body_ct IS NOT OLD.body_ct)))
         OR (OLD.body IS NULL AND OLD.body_ct IS NOT NULL AND NEW.body_ct IS NULL AND NOT (NEW.status = 'deleted'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.body IS NOT NULL AND NEW.body <> '' AND NEW.body IS NOT OLD.body COLLATE BINARY AND NOT (NEW.status = 'deleted'))
         OR (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (COALESCE(NEW.external_id, '') = '' AND NEW.external_id_ct IS NOT NULL AND (NEW.external_id_ct IS NOT OLD.external_id_ct OR (NEW.external_id IS NOT OLD.external_id COLLATE BINARY))))
         OR (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (NOT (COALESCE(NEW.external_id, '') = '') AND (NEW.external_id IS NOT OLD.external_id COLLATE BINARY) AND (NEW.external_id_ct IS NULL OR NEW.external_id_ct IS OLD.external_id_ct)))
         OR ((NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.external_id IS NOT NULL AND NEW.external_id_ct IS NOT OLD.external_id_ct)))
         OR (OLD.external_id IS NULL AND OLD.external_id_ct IS NOT NULL AND NEW.external_id_ct IS NULL AND NOT (NEW.status = 'deleted'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.external_id IS NOT NULL AND NEW.external_id <> '' AND NEW.external_id IS NOT OLD.external_id COLLATE BINARY AND NOT (NEW.status = 'deleted'))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER integration_records_keyed_hash_insert BEFORE INSERT ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.external_id_mac IS NOT NULL OR NEW.content_mac IS NOT NULL
       ELSE (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (COALESCE(NEW.external_id, '') = '') <> (NEW.external_id_mac IS NULL))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NEW.content_hash IS NULL) <> (NEW.content_mac IS NULL))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER integration_records_keyed_hash_update BEFORE UPDATE ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.external_id_mac IS NOT NULL AND NEW.external_id_mac IS NOT OLD.external_id_mac) OR (NEW.content_mac IS NOT NULL AND NEW.content_mac IS NOT OLD.content_mac)
       ELSE (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND ((COALESCE(NEW.external_id, '') = '') AND NEW.external_id_mac IS NOT NULL AND (NEW.external_id_mac IS NOT OLD.external_id_mac OR (NEW.provider IS NOT OLD.provider COLLATE BINARY OR NEW.scope IS NOT OLD.scope COLLATE BINARY OR NEW.external_id IS NOT OLD.external_id COLLATE BINARY))))
         OR (NOT (NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND (NOT (COALESCE(NEW.external_id, '') = '') AND (NEW.provider IS NOT OLD.provider COLLATE BINARY OR NEW.scope IS NOT OLD.scope COLLATE BINARY OR NEW.external_id IS NOT OLD.external_id COLLATE BINARY) AND (NEW.external_id_mac IS NULL OR NEW.external_id_mac IS OLD.external_id_mac)))
         OR ((NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL) AND NOT (OLD.external_id IS NULL AND OLD.external_id_ct IS NOT NULL) AND NEW.external_id_mac IS NOT OLD.external_id_mac)
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND ((NEW.content_hash IS NULL) AND NEW.content_mac IS NOT NULL AND (NEW.content_mac IS NOT OLD.content_mac OR (NEW.kind IS NOT OLD.kind COLLATE BINARY OR NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.body IS NOT OLD.body COLLATE BINARY OR NEW.occurred_at IS NOT OLD.occurred_at COLLATE BINARY OR NEW.content_hash IS NOT OLD.content_hash COLLATE BINARY))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (NEW.content_hash IS NULL) AND (NEW.kind IS NOT OLD.kind COLLATE BINARY OR NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.body IS NOT OLD.body COLLATE BINARY OR NEW.occurred_at IS NOT OLD.occurred_at COLLATE BINARY OR NEW.content_hash IS NOT OLD.content_hash COLLATE BINARY) AND (NEW.content_mac IS NULL OR NEW.content_mac IS OLD.content_mac)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT (OLD.title IS NULL AND OLD.title_ct IS NOT NULL) AND NEW.content_mac IS NOT OLD.content_mac)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER integration_records_change BEFORE UPDATE ON integration_records
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.connection_id IS OLD.connection_id AND NEW.provider IS OLD.provider AND NEW.scope IS OLD.scope AND NEW.kind IS OLD.kind AND ((NEW.external_id IS OLD.external_id AND NOT (OLD.external_id IS NULL AND OLD.external_id_ct IS NOT NULL AND NEW.external_id_ct IS NOT OLD.external_id_ct)) OR (OLD.external_id IS NOT NULL AND NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL AND NEW.external_id_ct IS OLD.external_id_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.title IS OLD.title AND NOT (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)) OR (OLD.title IS NOT NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.title_ct IS OLD.title_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.body IS OLD.body AND NOT (OLD.body IS NULL AND OLD.body_ct IS NOT NULL AND NEW.body_ct IS NOT OLD.body_ct)) OR (OLD.body IS NOT NULL AND NEW.body IS NULL AND NEW.body_ct IS NOT NULL AND NEW.body_ct IS OLD.body_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.occurred_at IS OLD.occurred_at AND NEW.retrieved_at IS OLD.retrieved_at AND ((NEW.content_hash IS OLD.content_hash) OR (OLD.content_hash IS NOT NULL AND NEW.content_hash IS NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.content_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.screening IS OLD.screening AND NEW.screening_rule IS OLD.screening_rule AND NEW.supersedes IS OLD.supersedes AND NEW.status IS OLD.status AND NEW.excluded IS OLD.excluded AND NEW.memory_id IS OLD.memory_id AND NEW.import_claim IS OLD.import_claim AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.connection_id IS NOT OLD.connection_id
  OR NEW.provider IS NOT OLD.provider OR NEW.scope IS NOT OLD.scope OR NEW.kind IS NOT OLD.kind
  OR ((NEW.external_id IS NOT OLD.external_id AND NOT (OLD.external_id IS NOT NULL AND NEW.external_id IS NULL AND NEW.external_id_ct IS NOT NULL AND NEW.external_id_ct IS OLD.external_id_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.external_id IS NULL AND OLD.external_id_ct IS NOT NULL AND NEW.external_id_ct IS NOT OLD.external_id_ct)) OR NEW.retrieved_at IS NOT OLD.retrieved_at
  OR NEW.screening IS NOT OLD.screening OR NEW.screening_rule IS NOT OLD.screening_rule
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at OR NEW.import_claim IS NOT OLD.import_claim
  OR (NEW.status <> 'deleted' AND (((NEW.title IS NOT OLD.title AND NOT (OLD.title IS NOT NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.title_ct IS OLD.title_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)) OR ((NEW.body IS NOT OLD.body AND NOT (OLD.body IS NOT NULL AND NEW.body IS NULL AND NEW.body_ct IS NOT NULL AND NEW.body_ct IS OLD.body_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.body IS NULL AND OLD.body_ct IS NOT NULL AND NEW.body_ct IS NOT OLD.body_ct)) OR ((NEW.content_hash IS NOT OLD.content_hash AND NOT (OLD.content_hash IS NOT NULL AND NEW.content_hash IS NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.content_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment)))) OR NEW.occurred_at IS NOT OLD.occurred_at))
  OR (NEW.status IS NOT OLD.status AND NOT ((OLD.status = 'available' AND NEW.status IN ('superseded', 'deleted')) OR (OLD.status = 'superseded' AND NEW.status = 'deleted')))
  OR (OLD.memory_id IS NOT NULL AND NEW.memory_id IS NOT OLD.memory_id AND NEW.status <> 'deleted'))
BEGIN SELECT RAISE(ABORT, 'invalid_record_change'); END;

-- evie:step integration_connections
ALTER TABLE integration_connections RENAME TO integration_connections__f1012b_old;
CREATE TABLE integration_connections (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id),
  provider               TEXT NOT NULL CHECK (provider IN ('mock_calendar', 'mock_notes')),
  status                 TEXT NOT NULL CHECK (status IN ('connected', 'expired', 'error', 'disconnected')),
  credential_ref         TEXT,
  credential_expires_at  TEXT,
  error_code             TEXT,
  last_checked_at        TEXT,
  last_import_at         TEXT,
  version                INTEGER NOT NULL CHECK (version >= 1),
  last_claim             TEXT,
  connected_at           TEXT NOT NULL,
  disconnected_at        TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL, credential_ref_ct TEXT CHECK (credential_ref_ct IS NULL OR credential_ref_ct LIKE 'enc:v1:%'),
  CHECK ((status = 'disconnected') = (disconnected_at IS NOT NULL)),
  CHECK (status = 'disconnected' OR ((credential_ref IS NOT NULL OR credential_ref_ct IS NOT NULL) AND credential_expires_at IS NOT NULL)),
  CHECK (status <> 'disconnected' OR (credential_ref IS NULL AND credential_ref_ct IS NULL))
);
INSERT INTO integration_connections (rowid, id, user_id, provider, status, credential_ref, credential_expires_at, error_code, last_checked_at, last_import_at, version, last_claim, connected_at, disconnected_at, created_at, updated_at, credential_ref_ct) SELECT rowid, id, user_id, provider, status, credential_ref, credential_expires_at, error_code, last_checked_at, last_import_at, version, last_claim, connected_at, disconnected_at, created_at, updated_at, credential_ref_ct FROM integration_connections__f1012b_old;
DROP TABLE integration_connections__f1012b_old;
CREATE UNIQUE INDEX idx_integration_connections_live ON integration_connections(user_id, provider) WHERE status <> 'disconnected';
CREATE TRIGGER integration_connections_owner_only BEFORE INSERT ON integration_connections
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER integration_connections_new BEFORE INSERT ON integration_connections
WHEN NEW.status IS NOT 'connected' OR NEW.version IS NOT 1
  OR NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)
BEGIN SELECT RAISE(ABORT, 'integrations_disabled'); END;
CREATE TRIGGER integration_connections_no_delete BEFORE DELETE ON integration_connections
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER integration_connections_change BEFORE UPDATE ON integration_connections
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.provider IS OLD.provider AND NEW.status IS OLD.status AND ((NEW.credential_ref IS OLD.credential_ref AND NOT (OLD.credential_ref IS NULL AND OLD.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS NOT OLD.credential_ref_ct)) OR (OLD.credential_ref IS NOT NULL AND NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS OLD.credential_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.credential_expires_at IS OLD.credential_expires_at AND NEW.error_code IS OLD.error_code AND NEW.last_checked_at IS OLD.last_checked_at AND NEW.last_import_at IS OLD.last_import_at AND NEW.version IS OLD.version AND NEW.last_claim IS OLD.last_claim AND NEW.connected_at IS OLD.connected_at AND NEW.disconnected_at IS OLD.disconnected_at AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'disconnected'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.provider IS NOT OLD.provider
  OR NEW.created_at IS NOT OLD.created_at OR NEW.connected_at IS NOT OLD.connected_at
  OR NEW.version IS NOT OLD.version + 1
  OR (NEW.status = 'connected' AND OLD.status <> 'connected'
      AND NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)))
BEGIN SELECT RAISE(ABORT, 'invalid_integration_change'); END;
CREATE TRIGGER integration_connections_dual_write_insert BEFORE INSERT ON integration_connections
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.credential_ref_ct IS NOT NULL
       ELSE (NOT (NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL) AND (COALESCE(NEW.credential_ref, '') = '') <> (NEW.credential_ref_ct IS NULL))
         OR ((NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.credential_ref IS NOT NULL AND NEW.credential_ref <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER integration_connections_dual_write_update BEFORE UPDATE ON integration_connections
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS NOT OLD.credential_ref_ct)
       ELSE (NOT (NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL) AND (COALESCE(NEW.credential_ref, '') = '' AND NEW.credential_ref_ct IS NOT NULL AND (NEW.credential_ref_ct IS NOT OLD.credential_ref_ct OR (NEW.credential_ref IS NOT OLD.credential_ref COLLATE BINARY))))
         OR (NOT (NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL) AND (NOT (COALESCE(NEW.credential_ref, '') = '') AND (NEW.credential_ref IS NOT OLD.credential_ref COLLATE BINARY) AND (NEW.credential_ref_ct IS NULL OR NEW.credential_ref_ct IS OLD.credential_ref_ct)))
         OR ((NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.credential_ref IS NOT NULL AND NEW.credential_ref_ct IS NOT OLD.credential_ref_ct)))
         OR (OLD.credential_ref IS NULL AND OLD.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS NULL AND NOT (NEW.status = 'disconnected'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.credential_ref IS NOT NULL AND NEW.credential_ref <> '' AND NEW.credential_ref IS NOT OLD.credential_ref COLLATE BINARY AND NOT (NEW.status = 'disconnected'))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step action_requests
ALTER TABLE action_requests RENAME TO action_requests__f1012b_old;
CREATE TABLE action_requests (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  type          TEXT NOT NULL,
  resource      TEXT NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('owner', 'assistant')),
  status        TEXT NOT NULL CHECK (status IN ('proposed', 'prepared', 'awaiting_approval', 'approved', 'rejected', 'executing', 'completed', 'failed', 'cancelled', 'expired')),
  payload       TEXT,
  payload_hash  TEXT CHECK (payload_hash IS NULL OR length(payload_hash) = 64),
  summary       TEXT,
  approval_id   TEXT,
  result        TEXT,
  error_code    TEXT,
  revision      INTEGER NOT NULL CHECK (revision >= 1),
  last_claim    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
, purpose TEXT CHECK (purpose IS NULL OR length(purpose) BETWEEN 1 AND 1000), client_request_id TEXT, payload_ct TEXT CHECK (payload_ct IS NULL OR payload_ct LIKE 'enc:v1:%'), summary_ct TEXT CHECK (summary_ct IS NULL OR summary_ct LIKE 'enc:v1:%'), purpose_ct TEXT CHECK (purpose_ct IS NULL OR purpose_ct LIKE 'enc:v1:%'), result_ct TEXT CHECK (result_ct IS NULL OR result_ct LIKE 'enc:v1:%'), payload_mac TEXT CHECK (payload_mac IS NULL OR payload_mac LIKE 'hmac:v1:%'), approval_token TEXT
  CHECK (approval_token IS NULL OR (length(approval_token) = 64 AND approval_token NOT GLOB '*[^0-9a-f]*')),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (payload IS NOT NULL OR payload_ct IS NOT NULL),
  CHECK (summary IS NOT NULL OR summary_ct IS NOT NULL),
  CHECK (payload_hash IS NOT NULL OR (payload IS NULL AND payload_ct IS NOT NULL AND payload_mac IS NOT NULL))
);
INSERT INTO action_requests (rowid, id, user_id, type, resource, origin, status, payload, payload_hash, summary, approval_id, result, error_code, revision, last_claim, created_at, updated_at, expires_at, purpose, client_request_id, payload_ct, summary_ct, purpose_ct, result_ct, payload_mac, approval_token) SELECT rowid, id, user_id, type, resource, origin, status, payload, payload_hash, summary, approval_id, result, error_code, revision, last_claim, created_at, updated_at, expires_at, purpose, client_request_id, payload_ct, summary_ct, purpose_ct, result_ct, payload_mac, approval_token FROM action_requests__f1012b_old;
DROP TABLE action_requests__f1012b_old;
CREATE INDEX idx_action_requests_owner ON action_requests(user_id, status, created_at);
CREATE UNIQUE INDEX idx_action_requests_client_request ON action_requests(user_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX idx_action_requests_approval_token ON action_requests(approval_token) WHERE approval_token IS NOT NULL;
CREATE TRIGGER action_requests_owner_only BEFORE INSERT ON action_requests
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER action_requests_new BEFORE INSERT ON action_requests
WHEN NEW.status IS NOT 'proposed' OR NEW.approval_id IS NOT NULL OR NEW.revision IS NOT 1
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;
CREATE TRIGGER action_requests_no_delete BEFORE DELETE ON action_requests
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER action_requests_purpose_fixed BEFORE UPDATE ON action_requests
WHEN ((NEW.purpose IS NOT OLD.purpose AND NOT (OLD.purpose IS NOT NULL AND NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL AND NEW.purpose_ct IS OLD.purpose_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.purpose IS NULL AND OLD.purpose_ct IS NOT NULL AND NEW.purpose_ct IS NOT OLD.purpose_ct)) OR NEW.client_request_id IS NOT OLD.client_request_id
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;
CREATE TRIGGER action_requests_transition BEFORE UPDATE ON action_requests
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.type IS OLD.type AND NEW.resource IS OLD.resource AND NEW.origin IS OLD.origin AND NEW.status IS OLD.status AND ((NEW.payload IS OLD.payload AND NOT (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct)) OR (OLD.payload IS NOT NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS OLD.payload_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.payload_hash IS OLD.payload_hash) OR (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.summary IS OLD.summary AND NOT (OLD.summary IS NULL AND OLD.summary_ct IS NOT NULL AND NEW.summary_ct IS NOT OLD.summary_ct)) OR (OLD.summary IS NOT NULL AND NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL AND NEW.summary_ct IS OLD.summary_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.approval_id IS OLD.approval_id AND ((NEW.result IS OLD.result AND NOT (OLD.result IS NULL AND OLD.result_ct IS NOT NULL AND NEW.result_ct IS NOT OLD.result_ct)) OR (OLD.result IS NOT NULL AND NEW.result IS NULL AND NEW.result_ct IS NOT NULL AND NEW.result_ct IS OLD.result_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.error_code IS OLD.error_code AND NEW.revision IS OLD.revision AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.expires_at IS OLD.expires_at AND ((NEW.purpose IS OLD.purpose AND NOT (OLD.purpose IS NULL AND OLD.purpose_ct IS NOT NULL AND NEW.purpose_ct IS NOT OLD.purpose_ct)) OR (OLD.purpose IS NOT NULL AND NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL AND NEW.purpose_ct IS OLD.purpose_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.client_request_id IS OLD.client_request_id)
  AND (OLD.status IN ('rejected', 'completed', 'failed', 'cancelled', 'expired')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.type IS NOT OLD.type OR NEW.resource IS NOT OLD.resource
  OR NEW.origin IS NOT OLD.origin OR NEW.created_at IS NOT OLD.created_at
  OR NEW.revision IS NOT OLD.revision + 1
  OR (NEW.status IS NOT OLD.status AND NOT (
       (OLD.status = 'proposed' AND NEW.status IN ('prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'prepared' AND NEW.status IN ('awaiting_approval', 'cancelled', 'expired'))
    OR (OLD.status = 'awaiting_approval' AND NEW.status IN ('approved', 'rejected', 'prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'approved' AND NEW.status IN ('executing', 'prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'executing' AND NEW.status IN ('completed', 'failed'))
  ))
  OR ((((NEW.payload IS NOT OLD.payload AND NOT (OLD.payload IS NOT NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS OLD.payload_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct)) OR ((NEW.payload_hash IS NOT OLD.payload_hash AND NOT (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))))) AND (NEW.status IS NOT 'prepared' OR NEW.approval_id IS NOT NULL))
  OR (NEW.status = 'approved' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND (payload_hash = NEW.payload_hash OR (payload_hash IS NULL AND NEW.payload_hash IS NULL AND payload_mac IS NOT NULL AND payload_mac = NEW.payload_mac)) AND consumed_at IS NULL))
  OR (NEW.status = 'executing' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND (payload_hash = NEW.payload_hash OR (payload_hash IS NULL AND NEW.payload_hash IS NULL AND payload_mac IS NOT NULL AND payload_mac = NEW.payload_mac)) AND consumed_at IS NOT NULL))
  OR (NEW.status IN ('prepared', 'awaiting_approval') AND NEW.approval_id IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;
CREATE TRIGGER action_requests_dual_write_insert BEFORE INSERT ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.payload_ct IS NOT NULL OR NEW.summary_ct IS NOT NULL OR NEW.purpose_ct IS NOT NULL OR NEW.result_ct IS NOT NULL
       ELSE (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (COALESCE(NEW.payload, '') = '') <> (NEW.payload_ct IS NULL))
         OR ((NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.payload IS NOT NULL AND NEW.payload <> '')
         OR (NOT (NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL) AND (COALESCE(NEW.summary, '') = '') <> (NEW.summary_ct IS NULL))
         OR ((NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.summary IS NOT NULL AND NEW.summary <> '')
         OR (NOT (NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL) AND (COALESCE(NEW.purpose, '') = '') <> (NEW.purpose_ct IS NULL))
         OR ((NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.purpose IS NOT NULL AND NEW.purpose <> '')
         OR (NOT (NEW.result IS NULL AND NEW.result_ct IS NOT NULL) AND (COALESCE(NEW.result, '') = '') <> (NEW.result_ct IS NULL))
         OR ((NEW.result IS NULL AND NEW.result_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.result IS NOT NULL AND NEW.result <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER action_requests_dual_write_update BEFORE UPDATE ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct) OR (NEW.summary_ct IS NOT NULL AND NEW.summary_ct IS NOT OLD.summary_ct) OR (NEW.purpose_ct IS NOT NULL AND NEW.purpose_ct IS NOT OLD.purpose_ct) OR (NEW.result_ct IS NOT NULL AND NEW.result_ct IS NOT OLD.result_ct)
       ELSE (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (COALESCE(NEW.payload, '') = '' AND NEW.payload_ct IS NOT NULL AND (NEW.payload_ct IS NOT OLD.payload_ct OR (NEW.payload IS NOT OLD.payload COLLATE BINARY))))
         OR (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (NOT (COALESCE(NEW.payload, '') = '') AND (NEW.payload IS NOT OLD.payload COLLATE BINARY) AND (NEW.payload_ct IS NULL OR NEW.payload_ct IS OLD.payload_ct)))
         OR ((NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.payload IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct)))
         OR (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL AND NEW.payload_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.payload IS NOT NULL AND NEW.payload <> '' AND NEW.payload IS NOT OLD.payload COLLATE BINARY AND NOT (0))
         OR (NOT (NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL) AND (COALESCE(NEW.summary, '') = '' AND NEW.summary_ct IS NOT NULL AND (NEW.summary_ct IS NOT OLD.summary_ct OR (NEW.summary IS NOT OLD.summary COLLATE BINARY))))
         OR (NOT (NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL) AND (NOT (COALESCE(NEW.summary, '') = '') AND (NEW.summary IS NOT OLD.summary COLLATE BINARY) AND (NEW.summary_ct IS NULL OR NEW.summary_ct IS OLD.summary_ct)))
         OR ((NEW.summary IS NULL AND NEW.summary_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.summary IS NOT NULL AND NEW.summary_ct IS NOT OLD.summary_ct)))
         OR (OLD.summary IS NULL AND OLD.summary_ct IS NOT NULL AND NEW.summary_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.summary IS NOT NULL AND NEW.summary <> '' AND NEW.summary IS NOT OLD.summary COLLATE BINARY AND NOT (0))
         OR (NOT (NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL) AND (COALESCE(NEW.purpose, '') = '' AND NEW.purpose_ct IS NOT NULL AND (NEW.purpose_ct IS NOT OLD.purpose_ct OR (NEW.purpose IS NOT OLD.purpose COLLATE BINARY))))
         OR (NOT (NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL) AND (NOT (COALESCE(NEW.purpose, '') = '') AND (NEW.purpose IS NOT OLD.purpose COLLATE BINARY) AND (NEW.purpose_ct IS NULL OR NEW.purpose_ct IS OLD.purpose_ct)))
         OR ((NEW.purpose IS NULL AND NEW.purpose_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.purpose IS NOT NULL AND NEW.purpose_ct IS NOT OLD.purpose_ct)))
         OR (OLD.purpose IS NULL AND OLD.purpose_ct IS NOT NULL AND NEW.purpose_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.purpose IS NOT NULL AND NEW.purpose <> '' AND NEW.purpose IS NOT OLD.purpose COLLATE BINARY AND NOT (0))
         OR (NOT (NEW.result IS NULL AND NEW.result_ct IS NOT NULL) AND (COALESCE(NEW.result, '') = '' AND NEW.result_ct IS NOT NULL AND (NEW.result_ct IS NOT OLD.result_ct OR (NEW.result IS NOT OLD.result COLLATE BINARY))))
         OR (NOT (NEW.result IS NULL AND NEW.result_ct IS NOT NULL) AND (NOT (COALESCE(NEW.result, '') = '') AND (NEW.result IS NOT OLD.result COLLATE BINARY) AND (NEW.result_ct IS NULL OR NEW.result_ct IS OLD.result_ct)))
         OR ((NEW.result IS NULL AND NEW.result_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.result IS NOT NULL AND NEW.result_ct IS NOT OLD.result_ct)))
         OR (OLD.result IS NULL AND OLD.result_ct IS NOT NULL AND NEW.result_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.result IS NOT NULL AND NEW.result <> '' AND NEW.result IS NOT OLD.result COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER action_requests_token_insert BEFORE INSERT ON action_requests
WHEN NEW.approval_token IS NULL
BEGIN SELECT RAISE(ABORT, 'invalid_approval_token'); END;
CREATE TRIGGER action_requests_token_update BEFORE UPDATE ON action_requests
WHEN (NEW.approval_token IS NOT OLD.approval_token AND NOT (
        (NEW.approval_token IS NOT NULL AND (((NEW.payload_hash IS NOT OLD.payload_hash AND NOT (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment)))) OR ((NEW.payload IS NOT OLD.payload COLLATE BINARY AND NOT (OLD.payload IS NOT NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS OLD.payload_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct))
           OR (NEW.status IS NOT OLD.status AND NEW.status IN ('prepared', 'awaiting_approval'))))
     OR (OLD.status = 'awaiting_approval' AND NEW.status = 'approved' AND NEW.approval_token IS NULL)))
  OR ((((NEW.payload_hash IS NOT OLD.payload_hash AND NOT (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment)))) OR ((NEW.payload IS NOT OLD.payload COLLATE BINARY AND NOT (OLD.payload IS NOT NULL AND NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS OLD.payload_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct))) AND (NEW.approval_token IS NULL OR NEW.approval_token IS OLD.approval_token))
  OR (NEW.status = 'awaiting_approval' AND NEW.approval_token IS NULL)
  OR (OLD.status = 'awaiting_approval' AND NEW.status = 'approved' AND NEW.approval_token IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'invalid_approval_token'); END;
CREATE TRIGGER action_requests_keyed_hash_insert BEFORE INSERT ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.payload_mac IS NOT NULL
       ELSE (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (COALESCE(NEW.payload, '') = '') <> (NEW.payload_mac IS NULL))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER action_requests_keyed_hash_update BEFORE UPDATE ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.payload_mac IS NOT NULL AND NEW.payload_mac IS NOT OLD.payload_mac)
       ELSE (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND ((COALESCE(NEW.payload, '') = '') AND NEW.payload_mac IS NOT NULL AND (NEW.payload_mac IS NOT OLD.payload_mac OR (NEW.payload IS NOT OLD.payload COLLATE BINARY))))
         OR (NOT (NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND (NOT (COALESCE(NEW.payload, '') = '') AND (NEW.payload IS NOT OLD.payload COLLATE BINARY OR NEW.type IS NOT OLD.type COLLATE BINARY OR NEW.resource IS NOT OLD.resource COLLATE BINARY)
             AND (NEW.payload_mac IS NULL OR NEW.payload_mac IS OLD.payload_mac)))
         OR ((NEW.payload IS NULL AND NEW.payload_ct IS NOT NULL) AND NOT (OLD.payload IS NULL AND OLD.payload_ct IS NOT NULL) AND NEW.payload_mac IS NOT OLD.payload_mac)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER action_requests_mac_binding BEFORE UPDATE ON action_requests
WHEN NEW.status IN ('approved', 'executing') AND NEW.status IS NOT OLD.status
  AND NOT EXISTS (SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_mac IS NEW.payload_mac)
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

-- evie:step action_approvals
ALTER TABLE action_approvals RENAME TO action_approvals__f1012b_old;
CREATE TABLE action_approvals (
  id                TEXT PRIMARY KEY,
  action_id         TEXT NOT NULL REFERENCES action_requests(id),
  user_id           TEXT NOT NULL REFERENCES users(id),
  session_lineage   TEXT NOT NULL,
  payload_hash      TEXT CHECK (payload_hash IS NULL OR length(payload_hash) = 64),
  permissions       TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  consumed_at       TEXT,
  consumed_claim    TEXT
, payload_mac TEXT CHECK (payload_mac IS NULL OR payload_mac LIKE 'hmac:v1:%'),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (payload_hash IS NOT NULL OR payload_mac IS NOT NULL)
);
INSERT INTO action_approvals (rowid, id, action_id, user_id, session_lineage, payload_hash, permissions, created_at, expires_at, consumed_at, consumed_claim, payload_mac) SELECT rowid, id, action_id, user_id, session_lineage, payload_hash, permissions, created_at, expires_at, consumed_at, consumed_claim, payload_mac FROM action_approvals__f1012b_old;
DROP TABLE action_approvals__f1012b_old;
CREATE INDEX idx_action_approvals_action ON action_approvals(action_id);
CREATE TRIGGER action_approvals_new BEFORE INSERT ON action_approvals
WHEN NEW.consumed_at IS NOT NULL OR NEW.consumed_claim IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM action_requests WHERE id = NEW.action_id AND user_id = NEW.user_id AND (payload_hash = NEW.payload_hash OR (payload_hash IS NULL AND NEW.payload_hash IS NULL AND payload_mac IS NOT NULL AND payload_mac = NEW.payload_mac)) AND status = 'awaiting_approval')
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;
CREATE TRIGGER action_approvals_no_delete BEFORE DELETE ON action_approvals
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER action_approvals_consume_once BEFORE UPDATE ON action_approvals
WHEN NOT (NEW.id IS OLD.id AND NEW.action_id IS OLD.action_id AND NEW.user_id IS OLD.user_id AND NEW.session_lineage IS OLD.session_lineage AND ((NEW.payload_hash IS OLD.payload_hash) OR (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.permissions IS OLD.permissions AND NEW.created_at IS OLD.created_at AND NEW.expires_at IS OLD.expires_at AND NEW.consumed_at IS OLD.consumed_at AND NEW.consumed_claim IS OLD.consumed_claim)
  AND (OLD.consumed_at IS NOT NULL
  OR NEW.consumed_at IS NULL OR NEW.consumed_claim IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.action_id IS NOT OLD.action_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.session_lineage IS NOT OLD.session_lineage OR ((NEW.payload_hash IS NOT OLD.payload_hash AND NOT (OLD.payload_hash IS NOT NULL AND NEW.payload_hash IS NULL AND NEW.payload_mac IS NOT NULL AND EXISTS (SELECT 1 FROM encryption_commitment))))
  OR NEW.permissions IS NOT OLD.permissions OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;
CREATE TRIGGER action_approvals_mac_insert BEFORE INSERT ON action_approvals
WHEN NEW.payload_mac IS NOT (SELECT payload_mac FROM action_requests WHERE id = NEW.action_id)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;
CREATE TRIGGER action_approvals_mac_update BEFORE UPDATE ON action_approvals
WHEN NEW.payload_mac IS NOT OLD.payload_mac AND NEW.payload_mac IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM action_requests WHERE id = NEW.action_id AND (payload_hash = NEW.payload_hash OR (payload_hash IS NULL AND NEW.payload_hash IS NULL AND payload_mac IS NOT NULL AND payload_mac = NEW.payload_mac)) AND payload_mac = NEW.payload_mac)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

-- evie:step exchange_requests
ALTER TABLE exchange_requests RENAME TO exchange_requests__f1012b_old;
CREATE TABLE exchange_requests (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id  TEXT NOT NULL CHECK (length(client_request_id) BETWEEN 8 AND 64),
  -- SHA-256 of what was asked (conversation + message): a request id can never be reused for different content.
  request_hash       TEXT CHECK (request_hash IS NULL OR length(request_hash) = 64),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  claim              TEXT NOT NULL,
  conversation_id    TEXT,
  user_message_id    TEXT,
  reply_message_id   TEXT,
  -- Counts only (received / sent / dropped), never message text.
  context            TEXT,
  error_code         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL, request_mac TEXT CHECK (request_mac IS NULL OR request_mac LIKE 'hmac:v1:%'),
  -- F10.12 Stage B (decision D3): when the unkeyed request_hash was cleared, at least 7 days after the last update.
  request_hash_cleared_at TEXT,
  UNIQUE (user_id, client_request_id),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK ((request_hash IS NULL) = (request_hash_cleared_at IS NOT NULL))
);
INSERT INTO exchange_requests (rowid, id, user_id, client_request_id, request_hash, status, claim, conversation_id, user_message_id, reply_message_id, context, error_code, created_at, updated_at, request_mac) SELECT rowid, id, user_id, client_request_id, request_hash, status, claim, conversation_id, user_message_id, reply_message_id, context, error_code, created_at, updated_at, request_mac FROM exchange_requests__f1012b_old;
DROP TABLE exchange_requests__f1012b_old;
CREATE INDEX idx_exchange_requests_owner ON exchange_requests(user_id, created_at);
CREATE TRIGGER exchange_requests_owner_immutable BEFORE UPDATE OF user_id, client_request_id, request_hash ON exchange_requests
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.client_request_id IS NOT OLD.client_request_id OR (NEW.request_hash IS NOT OLD.request_hash AND NOT (OLD.request_hash IS NOT NULL AND NEW.request_hash IS NULL AND OLD.request_hash_cleared_at IS NULL AND NEW.request_hash_cleared_at IS NOT NULL
       AND julianday(NEW.request_hash_cleared_at) >= julianday(OLD.updated_at) + 7))
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;
CREATE TRIGGER exchange_requests_completed_final BEFORE UPDATE ON exchange_requests
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.client_request_id IS OLD.client_request_id AND (NEW.request_hash IS OLD.request_hash OR (OLD.request_hash IS NOT NULL AND NEW.request_hash IS NULL AND OLD.request_hash_cleared_at IS NULL AND NEW.request_hash_cleared_at IS NOT NULL
       AND julianday(NEW.request_hash_cleared_at) >= julianday(OLD.updated_at) + 7)) AND NEW.status IS OLD.status AND NEW.claim IS OLD.claim AND NEW.conversation_id IS OLD.conversation_id AND NEW.user_message_id IS OLD.user_message_id AND NEW.reply_message_id IS OLD.reply_message_id AND NEW.context IS OLD.context AND NEW.error_code IS OLD.error_code AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'completed')
BEGIN SELECT RAISE(ABORT, 'request_completed'); END;
CREATE TRIGGER exchange_requests_keyed_hash_insert BEFORE INSERT ON exchange_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.request_mac IS NOT NULL
       ELSE NEW.request_mac IS NULL
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
CREATE TRIGGER exchange_requests_keyed_hash_update BEFORE UPDATE ON exchange_requests
WHEN NEW.request_mac IS NOT OLD.request_mac AND NEW.request_mac IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

-- evie:step operator_sandbox_items
ALTER TABLE operator_sandbox_items RENAME TO operator_sandbox_items__f1012b_old;
CREATE TABLE operator_sandbox_items (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  kind             TEXT NOT NULL CHECK (kind IN ('event', 'task')),
  title            TEXT CHECK (title IS NULL OR length(title) BETWEEN 1 AND 200),
  date             TEXT CHECK (date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  time             TEXT CHECK (time IS NULL OR time GLOB '[0-2][0-9]:[0-5][0-9]'),
  status           TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  created_by_key   TEXT NOT NULL UNIQUE,
  deleted_by_key   TEXT UNIQUE,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL, title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%'),
  CHECK ((status = 'deleted') = (deleted_by_key IS NOT NULL)),
  -- F10.12 Stage B: a value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (title IS NOT NULL OR title_ct IS NOT NULL)
);
INSERT INTO operator_sandbox_items (rowid, id, user_id, kind, title, date, time, status, created_by_key, deleted_by_key, created_at, updated_at, title_ct) SELECT rowid, id, user_id, kind, title, date, time, status, created_by_key, deleted_by_key, created_at, updated_at, title_ct FROM operator_sandbox_items__f1012b_old;
DROP TABLE operator_sandbox_items__f1012b_old;
CREATE TRIGGER operator_sandbox_items_owner_only BEFORE INSERT ON operator_sandbox_items
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active'
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER operator_sandbox_items_no_delete BEFORE DELETE ON operator_sandbox_items
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER operator_sandbox_items_change BEFORE UPDATE ON operator_sandbox_items
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.kind IS OLD.kind AND ((NEW.title IS OLD.title AND NOT (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)) OR (OLD.title IS NOT NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.title_ct IS OLD.title_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.date IS OLD.date AND NEW.time IS OLD.time AND NEW.status IS OLD.status AND NEW.created_by_key IS OLD.created_by_key AND NEW.deleted_by_key IS OLD.deleted_by_key AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'deleted' OR NEW.status IS NOT 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.kind IS NOT OLD.kind OR ((NEW.title IS NOT OLD.title AND NOT (OLD.title IS NOT NULL AND NEW.title IS NULL AND NEW.title_ct IS NOT NULL AND NEW.title_ct IS OLD.title_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct))
  OR NEW.date IS NOT OLD.date OR NEW.time IS NOT OLD.time OR NEW.created_by_key IS NOT OLD.created_by_key OR NEW.created_at IS NOT OLD.created_at)
BEGIN SELECT RAISE(ABORT, 'invalid_sandbox_change'); END;
CREATE TRIGGER operator_sandbox_items_dual_write_insert BEFORE INSERT ON operator_sandbox_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER operator_sandbox_items_dual_write_update BEFORE UPDATE ON operator_sandbox_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step other_rules
-- Derived plaintext and unkeyed hashes: after commitment no new value is written (only purge to NULL).
CREATE TRIGGER memories_commitment_derived BEFORE UPDATE OF search_text ON memories
WHEN EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.search_text IS NOT NULL AND NEW.search_text <> '' AND NEW.search_text IS NOT OLD.search_text
BEGIN SELECT RAISE(ABORT, 'plaintext_after_commitment'); END;
CREATE TRIGGER life_entities_commitment_derived BEFORE UPDATE OF search_text ON life_entities
WHEN EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.search_text IS NOT NULL AND NEW.search_text <> '' AND NEW.search_text IS NOT OLD.search_text
BEGIN SELECT RAISE(ABORT, 'plaintext_after_commitment'); END;
CREATE TRIGGER action_approvals_hash_insert BEFORE INSERT ON action_approvals
WHEN NEW.payload_hash IS NULL AND NOT EXISTS (SELECT 1 FROM encryption_commitment)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;
-- exchange_requests (decision D3): request_hash is required on insert, and is cleared only by the retention rule.
CREATE TRIGGER exchange_requests_hash_insert BEFORE INSERT ON exchange_requests
WHEN NEW.request_hash IS NULL OR NEW.request_hash_cleared_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'request_hash_required'); END;
CREATE TRIGGER exchange_requests_hash_retention BEFORE UPDATE ON exchange_requests
WHEN (NEW.request_hash IS NOT OLD.request_hash OR NEW.request_hash_cleared_at IS NOT OLD.request_hash_cleared_at) AND NOT (OLD.request_hash IS NOT NULL AND NEW.request_hash IS NULL AND OLD.request_hash_cleared_at IS NULL AND NEW.request_hash_cleared_at IS NOT NULL
       AND julianday(NEW.request_hash_cleared_at) >= julianday(OLD.updated_at) + 7)
BEGIN SELECT RAISE(ABORT, 'request_hash_retention'); END;

DROP TRIGGER sessions_dual_write_insert;
CREATE TRIGGER sessions_dual_write_insert BEFORE INSERT ON sessions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.device_label_ct IS NOT NULL
       ELSE (NOT (NEW.device_label IS NULL AND NEW.device_label_ct IS NOT NULL) AND (COALESCE(NEW.device_label, '') = '') <> (NEW.device_label_ct IS NULL))
         OR ((NEW.device_label IS NULL AND NEW.device_label_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.device_label IS NOT NULL AND NEW.device_label <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER sessions_dual_write_update;
CREATE TRIGGER sessions_dual_write_update BEFORE UPDATE ON sessions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.device_label_ct IS NOT NULL AND NEW.device_label_ct IS NOT OLD.device_label_ct)
       ELSE (NOT (NEW.device_label IS NULL AND NEW.device_label_ct IS NOT NULL) AND (COALESCE(NEW.device_label, '') = '' AND NEW.device_label_ct IS NOT NULL AND (NEW.device_label_ct IS NOT OLD.device_label_ct OR (NEW.device_label IS NOT OLD.device_label COLLATE BINARY))))
         OR (NOT (NEW.device_label IS NULL AND NEW.device_label_ct IS NOT NULL) AND (NOT (COALESCE(NEW.device_label, '') = '') AND (NEW.device_label IS NOT OLD.device_label COLLATE BINARY) AND (NEW.device_label_ct IS NULL OR NEW.device_label_ct IS OLD.device_label_ct)))
         OR ((NEW.device_label IS NULL AND NEW.device_label_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.device_label IS NOT NULL AND NEW.device_label_ct IS NOT OLD.device_label_ct)))
         OR (OLD.device_label IS NULL AND OLD.device_label_ct IS NOT NULL AND NEW.device_label_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.device_label IS NOT NULL AND NEW.device_label <> '' AND NEW.device_label IS NOT OLD.device_label COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER conversations_dual_write_insert;
CREATE TRIGGER conversations_dual_write_insert BEFORE INSERT ON conversations
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER conversations_dual_write_update;
CREATE TRIGGER conversations_dual_write_update BEFORE UPDATE ON conversations
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (0))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (0))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER life_links_dual_write_insert;
CREATE TRIGGER life_links_dual_write_insert BEFORE INSERT ON life_links
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.note_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL
       ELSE (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (COALESCE(NEW.note, '') = '') <> (NEW.note_ct IS NULL))
         OR ((NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.note IS NOT NULL AND NEW.note <> '')
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER life_links_dual_write_update;
CREATE TRIGGER life_links_dual_write_update BEFORE UPDATE ON life_links
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)
       ELSE (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (COALESCE(NEW.note, '') = '' AND NEW.note_ct IS NOT NULL AND (NEW.note_ct IS NOT OLD.note_ct OR (NEW.note IS NOT OLD.note COLLATE BINARY))))
         OR (NOT (NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (NOT (COALESCE(NEW.note, '') = '') AND (NEW.note IS NOT OLD.note COLLATE BINARY) AND (NEW.note_ct IS NULL OR NEW.note_ct IS OLD.note_ct)))
         OR ((NEW.note IS NULL AND NEW.note_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.note IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct)))
         OR (OLD.note IS NULL AND OLD.note_ct IS NOT NULL AND NEW.note_ct IS NULL AND NOT (NEW.status = 'deleted'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.note IS NOT NULL AND NEW.note <> '' AND NEW.note IS NOT OLD.note COLLATE BINARY AND NOT (NEW.status = 'deleted'))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY))))
         OR (NOT (NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct)))
         OR ((NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.source_ref IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)))
         OR (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NULL AND NOT (NEW.status = 'deleted'))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_ref IS NOT NULL AND NEW.source_ref <> '' AND NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY AND NOT (NEW.status = 'deleted'))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER life_links_change;
CREATE TRIGGER life_links_change BEFORE UPDATE ON life_links
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.from_kind IS OLD.from_kind AND NEW.from_id IS OLD.from_id AND NEW.to_kind IS OLD.to_kind AND NEW.to_id IS OLD.to_id AND NEW.relation IS OLD.relation AND NEW.status IS OLD.status AND NEW.evidence_kind IS OLD.evidence_kind AND NEW.confidence IS OLD.confidence AND NEW.source_type IS OLD.source_type AND ((NEW.source_ref IS OLD.source_ref AND NOT (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)) OR (OLD.source_ref IS NOT NULL AND NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS OLD.source_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND ((NEW.note IS OLD.note AND NOT (OLD.note IS NULL AND OLD.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct)) OR (OLD.note IS NOT NULL AND NEW.note IS NULL AND NEW.note_ct IS NOT NULL AND NEW.note_ct IS OLD.note_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.basis IS OLD.basis AND NEW.supersedes IS OLD.supersedes AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'deleted' OR (OLD.status = 'superseded' AND NEW.status IS NOT 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.from_kind IS NOT OLD.from_kind OR NEW.from_id IS NOT OLD.from_id
  OR NEW.to_kind IS NOT OLD.to_kind OR NEW.to_id IS NOT OLD.to_id OR NEW.relation IS NOT OLD.relation
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.status <> 'deleted' AND (((NEW.source_ref IS NOT OLD.source_ref AND NOT (OLD.source_ref IS NOT NULL AND NEW.source_ref IS NULL AND NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS OLD.source_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.source_ref IS NULL AND OLD.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)) OR ((NEW.note IS NOT OLD.note AND NOT (OLD.note IS NOT NULL AND NEW.note IS NULL AND NEW.note_ct IS NOT NULL AND NEW.note_ct IS OLD.note_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) OR (OLD.note IS NULL AND OLD.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct))))
  OR (NEW.status = 'deleted' AND ((NEW.source_ref IS NOT NULL OR NEW.source_ref_ct IS NOT NULL) OR (NEW.note IS NOT NULL OR NEW.note_ct IS NOT NULL))))
BEGIN SELECT RAISE(ABORT, 'invalid_life_link_change'); END;
