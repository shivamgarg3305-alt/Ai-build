-- F2.4: owner scope enforced by the database, not only by the application.
--
-- Rule: one owner's data can never be reached, changed or referenced through another owner's account. The application
-- scopes every query by the server-side session's user id; these constraints are the second layer, so that even a
-- query that forgot its owner filter cannot attach one owner's record to another owner's, or move a record between
-- owners.
--
--   1. messages gain user_id (backfilled from their conversation), so every personal row names its owner directly and
--      every message query can be scoped by owner without a join.
--   2. same-owner triggers: a child row may only reference a parent row of the SAME owner (message -> conversation,
--      attachment -> message, memory -> source message, task -> project, action -> permission,
--      recovery code -> recovery batch, session -> trusted device).
--   3. immutable ownership: user_id can never be changed on any personal table (a foreign-key SET NULL on audit_logs is
--      the only allowed change there), and a message can never be moved to another conversation.
--   4. the instruction revision ledger becomes append-only.
--
-- Upgrade-safe: no table is rebuilt and no row is deleted. Accounts, sessions, trusted devices and recovery data are
-- untouched apart from the new triggers. Error text is a fixed code and never includes row data.

-- 1. messages.user_id ---------------------------------------------------------------------------------------------
ALTER TABLE messages ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
UPDATE messages SET user_id = (SELECT c.user_id FROM conversations c WHERE c.id = messages.conversation_id);
CREATE INDEX idx_messages_owner ON messages(user_id, conversation_id, created_at);
CREATE INDEX idx_attachments_owner ON attachments(user_id, created_at);

-- 2. same-owner references ----------------------------------------------------------------------------------------
CREATE TRIGGER messages_same_owner_insert BEFORE INSERT ON messages
WHEN NEW.user_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER messages_owner_immutable BEFORE UPDATE OF user_id, conversation_id ON messages
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.conversation_id IS NOT OLD.conversation_id
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER attachments_same_owner_insert BEFORE INSERT ON attachments
WHEN NEW.message_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.message_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER attachments_same_owner_update BEFORE UPDATE OF user_id, message_id ON attachments
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.message_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER memories_same_owner_insert BEFORE INSERT ON memories
WHEN NEW.source_message_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER memories_same_owner_update BEFORE UPDATE OF user_id, source_message_id ON memories
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER tasks_same_owner_insert BEFORE INSERT ON tasks
WHEN NEW.project_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER tasks_same_owner_update BEFORE UPDATE OF user_id, project_id ON tasks
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER actions_same_owner_insert BEFORE INSERT ON actions
WHEN NEW.permission_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM permissions WHERE id = NEW.permission_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER actions_same_owner_update BEFORE UPDATE OF user_id, permission_id ON actions
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.permission_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM permissions WHERE id = NEW.permission_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER recovery_codes_same_owner_insert BEFORE INSERT ON recovery_codes
WHEN NOT EXISTS (SELECT 1 FROM recovery_batches WHERE id = NEW.batch_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER recovery_codes_owner_immutable BEFORE UPDATE OF user_id, batch_id ON recovery_codes
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.batch_id IS NOT OLD.batch_id
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER sessions_same_owner_insert BEFORE INSERT ON sessions
WHEN NEW.device_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM trusted_devices WHERE id = NEW.device_id AND user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

CREATE TRIGGER sessions_same_owner_update BEFORE UPDATE OF user_id, device_id ON sessions
WHEN NEW.user_id IS NOT OLD.user_id
  OR (NEW.device_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trusted_devices WHERE id = NEW.device_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'owner_mismatch'); END;

-- 3. immutable ownership on every other personal table ------------------------------------------------------------
CREATE TRIGGER conversations_owner_immutable BEFORE UPDATE OF user_id ON conversations
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER projects_owner_immutable BEFORE UPDATE OF user_id ON projects
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER permissions_owner_immutable BEFORE UPDATE OF user_id ON permissions
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER personality_settings_owner_immutable BEFORE UPDATE OF user_id ON personality_settings
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER user_preferences_owner_immutable BEFORE UPDATE OF user_id ON user_preferences
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER ai_usage_owner_immutable BEFORE UPDATE OF user_id ON ai_usage
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER trusted_devices_owner_immutable BEFORE UPDATE OF user_id ON trusted_devices
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

CREATE TRIGGER recovery_batches_owner_immutable BEFORE UPDATE OF user_id ON recovery_batches
WHEN NEW.user_id IS NOT OLD.user_id BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

-- audit_logs.user_id is ON DELETE SET NULL: clearing it is the only change allowed.
CREATE TRIGGER audit_logs_owner_immutable BEFORE UPDATE OF user_id ON audit_logs
WHEN NEW.user_id IS NOT OLD.user_id AND NEW.user_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

-- 4. the instruction revision ledger is append-only ---------------------------------------------------------------
CREATE TRIGGER instruction_revisions_no_update BEFORE UPDATE ON instruction_revisions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TRIGGER instruction_revisions_no_delete BEFORE DELETE ON instruction_revisions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
