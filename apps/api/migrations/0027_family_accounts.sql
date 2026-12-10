-- Family legacy, slice 2 (docs/FAMILY.md; owner decisions D-F1, D-F2, D-F4): separate, READ-ONLY family accounts.
--
-- A family member is NOT a user. They have no row in users, no owner session, no trusted device and no recovery codes;
-- they sign in with an EVIE-generated handle and their own password, and get a family session (family_sessions, its
-- own table and its own cookie). Nothing here can authenticate as the owner. The owner creates, grants and revokes.
--
-- Encryption (ENCRYPTION.md section 8): the owner's label for the member is E (label_ct; the same dual-write,
-- purge and commitment rules as operator_sandbox_items.title). The handle is EVIE-generated and random, not personal
-- data (R). password_hash and setup_code_hash are one-way hashes (R, as users.password_hash).

CREATE TABLE family_members (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  handle           TEXT NOT NULL UNIQUE CHECK (length(handle) = 17 AND handle GLOB 'family-[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9]'),
  label            TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 60),
  password_hash    TEXT,
  setup_code_hash  TEXT UNIQUE,
  setup_expires_at TEXT,
  grant_memories   INTEGER NOT NULL CHECK (grant_memories IN (0, 1)),
  grant_life       INTEGER NOT NULL CHECK (grant_life IN (0, 1)),
  status           TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  revoked_at       TEXT,
  label_ct         TEXT CHECK (label_ct IS NULL OR label_ct LIKE 'enc:v1:%'),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK ((setup_code_hash IS NULL) = (setup_expires_at IS NULL)),
  -- A revoked member keeps nothing that could sign in, and no grant.
  CHECK (status = 'active' OR (password_hash IS NULL AND setup_code_hash IS NULL AND grant_memories = 0 AND grant_life = 0)),
  -- A value is present as plaintext or (once purged) as its encrypted copy.
  CHECK (label IS NOT NULL OR label_ct IS NOT NULL)
);
CREATE INDEX idx_family_members_user ON family_members(user_id);

-- Only the bound owner's members, created active and without a password (the member sets it with the setup code).
CREATE TRIGGER family_members_owner_only BEFORE INSERT ON family_members
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active' OR NEW.password_hash IS NOT NULL OR NEW.setup_code_hash IS NULL
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
-- Kept as the record of who had access (revocation is a status, never a deletion).
CREATE TRIGGER family_members_no_delete BEFORE DELETE ON family_members
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- Identity never changes; revocation is final; the label changes only by being purged after commitment.
CREATE TRIGGER family_members_change BEFORE UPDATE ON family_members
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.handle IS NOT OLD.handle OR NEW.created_at IS NOT OLD.created_at
  OR NOT ((NEW.label IS OLD.label AND NOT (OLD.label IS NULL AND OLD.label_ct IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct))
          OR (OLD.label IS NOT NULL AND NEW.label IS NULL AND NEW.label_ct IS NOT NULL AND NEW.label_ct IS OLD.label_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
  OR (OLD.status = 'revoked' AND (NEW.status IS NOT 'revoked' OR NEW.revoked_at IS NOT OLD.revoked_at OR NEW.updated_at IS NOT OLD.updated_at))
BEGIN SELECT RAISE(ABORT, 'invalid_family_member_change'); END;
CREATE TRIGGER family_members_dual_write_insert BEFORE INSERT ON family_members
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.label_ct IS NOT NULL
       ELSE (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (COALESCE(NEW.label, '') = '') <> (NEW.label_ct IS NULL))
         OR ((NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.label IS NOT NULL AND NEW.label <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER family_members_dual_write_update BEFORE UPDATE ON family_members
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.label_ct IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct)
       ELSE (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (COALESCE(NEW.label, '') = '' AND NEW.label_ct IS NOT NULL AND (NEW.label_ct IS NOT OLD.label_ct OR (NEW.label IS NOT OLD.label COLLATE BINARY))))
         OR (NOT (NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (NOT (COALESCE(NEW.label, '') = '') AND (NEW.label IS NOT OLD.label COLLATE BINARY) AND (NEW.label_ct IS NULL OR NEW.label_ct IS OLD.label_ct)))
         OR ((NEW.label IS NULL AND NEW.label_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.label IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct)))
         OR (OLD.label IS NULL AND OLD.label_ct IS NOT NULL AND NEW.label_ct IS NULL)
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.label IS NOT NULL AND NEW.label <> '' AND NEW.label IS NOT OLD.label COLLATE BINARY)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- Family sessions: their own table, never the owner's sessions table. Only the token's HMAC is stored.
CREATE TABLE family_sessions (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES family_members(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  token_hash   TEXT NOT NULL UNIQUE,
  key_version  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_family_sessions_member ON family_sessions(member_id);
-- A session only for an active member of the bound owner who has set a password.
CREATE TRIGGER family_sessions_insert BEFORE INSERT ON family_sessions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM family_members m WHERE m.id = NEW.member_id AND m.user_id = NEW.user_id AND m.status = 'active' AND m.password_hash IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'family_member_inactive'); END;
-- Only the idle clock moves.
CREATE TRIGGER family_sessions_change BEFORE UPDATE ON family_sessions
WHEN NEW.id IS NOT OLD.id OR NEW.member_id IS NOT OLD.member_id OR NEW.user_id IS NOT OLD.user_id OR NEW.token_hash IS NOT OLD.token_hash
  OR NEW.key_version IS NOT OLD.key_version OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'invalid_family_session_change'); END;
-- Revocation, or a new setup code (a password reset), ends every session of that member in the same statement.
CREATE TRIGGER family_members_end_sessions AFTER UPDATE ON family_members
WHEN NEW.status = 'revoked' OR NEW.password_hash IS NOT OLD.password_hash
BEGIN DELETE FROM family_sessions WHERE member_id = NEW.id; END;
