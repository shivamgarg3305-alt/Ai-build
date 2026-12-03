-- F10.5: encrypted-storage foundation (docs/ENCRYPTION.md sections 8 and 13). ADDITIVE ONLY. Nothing is encrypted,
-- migrated, cleared or rewritten by this migration, and the application keeps reading and writing the plaintext columns.
--
-- 1. Encrypted columns ALONGSIDE the plaintext ones, for every field the approved inventory marks E (encrypted, *_ct)
--    and K (keyed hash: email_lookup, *_mac). All start NULL. Each only ever holds the documented form: enc:v1:... for
--    *_ct, hmac:v1:... for keyed hashes. The plaintext columns, their constraints, indexes and data are unchanged.
-- 2. Migration state and checkpoints: encryption_state (one row; this stage allows only 'plaintext', 'backfilling' and
--    'verified': the irreversible 'committed' state does not exist yet, so nothing can commit in F10.5),
--    encryption_backfill_progress (deterministic per-column checkpoints by rowid).
-- 3. Six existing protection rules refuse ANY update that does not perform their own transition. A backfill writes only
--    the new columns, so each of those rules now also requires that at least one PRE-EXISTING column changes before
--    it applies: an update that leaves every original column exactly as it was (it can only touch the new encrypted
--    columns) is not a transition and is not refused. Every original condition is kept word for word, so every change
--    to an original column is refused exactly as before. (Tested: the exemption lists exactly the table's original
--    columns, and the F2.6 / F6 / F8 / F9 suites run unchanged.)

ALTER TABLE users ADD COLUMN email_ct TEXT CHECK (email_ct IS NULL OR email_ct LIKE 'enc:v1:%');
ALTER TABLE users ADD COLUMN display_name_ct TEXT CHECK (display_name_ct IS NULL OR display_name_ct LIKE 'enc:v1:%');
ALTER TABLE sessions ADD COLUMN device_label_ct TEXT CHECK (device_label_ct IS NULL OR device_label_ct LIKE 'enc:v1:%');
ALTER TABLE trusted_devices ADD COLUMN label_ct TEXT CHECK (label_ct IS NULL OR label_ct LIKE 'enc:v1:%');
ALTER TABLE conversations ADD COLUMN title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%');
ALTER TABLE messages ADD COLUMN content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%');
ALTER TABLE user_preferences ADD COLUMN text_ct TEXT CHECK (text_ct IS NULL OR text_ct LIKE 'enc:v1:%');
ALTER TABLE personality_settings ADD COLUMN settings_ct TEXT CHECK (settings_ct IS NULL OR settings_ct LIKE 'enc:v1:%');
ALTER TABLE notification_preferences ADD COLUMN preferences_ct TEXT CHECK (preferences_ct IS NULL OR preferences_ct LIKE 'enc:v1:%');
ALTER TABLE memories ADD COLUMN content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%');
ALTER TABLE memories ADD COLUMN subject_ct TEXT CHECK (subject_ct IS NULL OR subject_ct LIKE 'enc:v1:%');
ALTER TABLE memories ADD COLUMN attribute_ct TEXT CHECK (attribute_ct IS NULL OR attribute_ct LIKE 'enc:v1:%');
ALTER TABLE memories ADD COLUMN metadata_ct TEXT CHECK (metadata_ct IS NULL OR metadata_ct LIKE 'enc:v1:%');
ALTER TABLE memory_versions ADD COLUMN content_ct TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%');
ALTER TABLE memory_versions ADD COLUMN source_ref_ct TEXT CHECK (source_ref_ct IS NULL OR source_ref_ct LIKE 'enc:v1:%');
ALTER TABLE memory_versions ADD COLUMN reason_ct TEXT CHECK (reason_ct IS NULL OR reason_ct LIKE 'enc:v1:%');
ALTER TABLE life_entities ADD COLUMN title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%');
ALTER TABLE life_entity_versions ADD COLUMN title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%');
ALTER TABLE life_entity_versions ADD COLUMN details_ct TEXT CHECK (details_ct IS NULL OR details_ct LIKE 'enc:v1:%');
ALTER TABLE life_entity_versions ADD COLUMN note_ct TEXT CHECK (note_ct IS NULL OR note_ct LIKE 'enc:v1:%');
ALTER TABLE life_entity_versions ADD COLUMN source_ref_ct TEXT CHECK (source_ref_ct IS NULL OR source_ref_ct LIKE 'enc:v1:%');
ALTER TABLE life_links ADD COLUMN note_ct TEXT CHECK (note_ct IS NULL OR note_ct LIKE 'enc:v1:%');
ALTER TABLE life_links ADD COLUMN source_ref_ct TEXT CHECK (source_ref_ct IS NULL OR source_ref_ct LIKE 'enc:v1:%');
ALTER TABLE integration_records ADD COLUMN title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%');
ALTER TABLE integration_records ADD COLUMN body_ct TEXT CHECK (body_ct IS NULL OR body_ct LIKE 'enc:v1:%');
ALTER TABLE integration_records ADD COLUMN external_id_ct TEXT CHECK (external_id_ct IS NULL OR external_id_ct LIKE 'enc:v1:%');
ALTER TABLE integration_connections ADD COLUMN credential_ref_ct TEXT CHECK (credential_ref_ct IS NULL OR credential_ref_ct LIKE 'enc:v1:%');
ALTER TABLE action_requests ADD COLUMN payload_ct TEXT CHECK (payload_ct IS NULL OR payload_ct LIKE 'enc:v1:%');
ALTER TABLE action_requests ADD COLUMN summary_ct TEXT CHECK (summary_ct IS NULL OR summary_ct LIKE 'enc:v1:%');
ALTER TABLE action_requests ADD COLUMN purpose_ct TEXT CHECK (purpose_ct IS NULL OR purpose_ct LIKE 'enc:v1:%');
ALTER TABLE action_requests ADD COLUMN result_ct TEXT CHECK (result_ct IS NULL OR result_ct LIKE 'enc:v1:%');
ALTER TABLE operator_sandbox_items ADD COLUMN title_ct TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%');
ALTER TABLE users ADD COLUMN email_lookup TEXT CHECK (email_lookup IS NULL OR email_lookup LIKE 'hmac:v1:%');
ALTER TABLE memories ADD COLUMN subject_mac TEXT CHECK (subject_mac IS NULL OR subject_mac LIKE 'hmac:v1:%');
ALTER TABLE memories ADD COLUMN attribute_mac TEXT CHECK (attribute_mac IS NULL OR attribute_mac LIKE 'hmac:v1:%');
ALTER TABLE memories ADD COLUMN content_mac TEXT CHECK (content_mac IS NULL OR content_mac LIKE 'hmac:v1:%');
ALTER TABLE integration_records ADD COLUMN external_id_mac TEXT CHECK (external_id_mac IS NULL OR external_id_mac LIKE 'hmac:v1:%');
ALTER TABLE integration_records ADD COLUMN content_mac TEXT CHECK (content_mac IS NULL OR content_mac LIKE 'hmac:v1:%');
ALTER TABLE action_requests ADD COLUMN payload_mac TEXT CHECK (payload_mac IS NULL OR payload_mac LIKE 'hmac:v1:%');
ALTER TABLE action_approvals ADD COLUMN payload_mac TEXT CHECK (payload_mac IS NULL OR payload_mac LIKE 'hmac:v1:%');
ALTER TABLE exchange_requests ADD COLUMN request_mac TEXT CHECK (request_mac IS NULL OR request_mac LIKE 'hmac:v1:%');
CREATE UNIQUE INDEX idx_users_email_lookup ON users(email_lookup) WHERE email_lookup IS NOT NULL;

CREATE TABLE encryption_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  state       TEXT NOT NULL CHECK (state IN ('plaintext', 'backfilling', 'verified')),
  dk_version  TEXT,
  updated_at  TEXT NOT NULL
);
INSERT INTO encryption_state (id, state, dk_version, updated_at) VALUES (1, 'plaintext', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
CREATE TRIGGER encryption_state_no_delete BEFORE DELETE ON encryption_state BEGIN SELECT RAISE(ABORT, 'encryption_state_protected'); END;
CREATE TRIGGER encryption_state_no_insert BEFORE INSERT ON encryption_state BEGIN SELECT RAISE(ABORT, 'encryption_state_protected'); END;

CREATE TABLE encryption_backfill_progress (
  table_name    TEXT NOT NULL,
  column_name   TEXT NOT NULL,
  last_rowid    INTEGER NOT NULL DEFAULT 0 CHECK (last_rowid >= 0),
  encrypted     INTEGER NOT NULL DEFAULT 0 CHECK (encrypted >= 0),
  skipped       INTEGER NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  status        TEXT NOT NULL CHECK (status IN ('pending', 'done')),
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (table_name, column_name)
);

-- action_requests_transition: the original rule, applied unless every original column is unchanged.
DROP TRIGGER action_requests_transition;
CREATE TRIGGER action_requests_transition BEFORE UPDATE ON action_requests
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.type IS OLD.type AND NEW.resource IS OLD.resource AND NEW.origin IS OLD.origin AND NEW.status IS OLD.status AND NEW.payload IS OLD.payload AND NEW.payload_hash IS OLD.payload_hash AND NEW.summary IS OLD.summary AND NEW.approval_id IS OLD.approval_id AND NEW.result IS OLD.result AND NEW.error_code IS OLD.error_code AND NEW.revision IS OLD.revision AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.expires_at IS OLD.expires_at AND NEW.purpose IS OLD.purpose AND NEW.client_request_id IS OLD.client_request_id)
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
  OR ((NEW.payload IS NOT OLD.payload OR NEW.payload_hash IS NOT OLD.payload_hash) AND (NEW.status IS NOT 'prepared' OR NEW.approval_id IS NOT NULL))
  OR (NEW.status = 'approved' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_hash = NEW.payload_hash AND consumed_at IS NULL))
  OR (NEW.status = 'executing' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_hash = NEW.payload_hash AND consumed_at IS NOT NULL))
  OR (NEW.status IN ('prepared', 'awaiting_approval') AND NEW.approval_id IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

-- action_approvals_consume_once: the original rule, applied unless every original column is unchanged.
DROP TRIGGER action_approvals_consume_once;
CREATE TRIGGER action_approvals_consume_once BEFORE UPDATE ON action_approvals
WHEN NOT (NEW.id IS OLD.id AND NEW.action_id IS OLD.action_id AND NEW.user_id IS OLD.user_id AND NEW.session_lineage IS OLD.session_lineage AND NEW.payload_hash IS OLD.payload_hash AND NEW.permissions IS OLD.permissions AND NEW.created_at IS OLD.created_at AND NEW.expires_at IS OLD.expires_at AND NEW.consumed_at IS OLD.consumed_at AND NEW.consumed_claim IS OLD.consumed_claim)
  AND (OLD.consumed_at IS NOT NULL
  OR NEW.consumed_at IS NULL OR NEW.consumed_claim IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.action_id IS NOT OLD.action_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.session_lineage IS NOT OLD.session_lineage OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.permissions IS NOT OLD.permissions OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

-- operator_sandbox_items_change: the original rule, applied unless every original column is unchanged.
DROP TRIGGER operator_sandbox_items_change;
CREATE TRIGGER operator_sandbox_items_change BEFORE UPDATE ON operator_sandbox_items
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.kind IS OLD.kind AND NEW.title IS OLD.title AND NEW.date IS OLD.date AND NEW.time IS OLD.time AND NEW.status IS OLD.status AND NEW.created_by_key IS OLD.created_by_key AND NEW.deleted_by_key IS OLD.deleted_by_key AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'deleted' OR NEW.status IS NOT 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.kind IS NOT OLD.kind OR NEW.title IS NOT OLD.title
  OR NEW.date IS NOT OLD.date OR NEW.time IS NOT OLD.time OR NEW.created_by_key IS NOT OLD.created_by_key OR NEW.created_at IS NOT OLD.created_at)
BEGIN SELECT RAISE(ABORT, 'invalid_sandbox_change'); END;

-- integration_connections_change: the original rule, applied unless every original column is unchanged.
DROP TRIGGER integration_connections_change;
CREATE TRIGGER integration_connections_change BEFORE UPDATE ON integration_connections
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.provider IS OLD.provider AND NEW.status IS OLD.status AND NEW.credential_ref IS OLD.credential_ref AND NEW.credential_expires_at IS OLD.credential_expires_at AND NEW.error_code IS OLD.error_code AND NEW.last_checked_at IS OLD.last_checked_at AND NEW.last_import_at IS OLD.last_import_at AND NEW.version IS OLD.version AND NEW.last_claim IS OLD.last_claim AND NEW.connected_at IS OLD.connected_at AND NEW.disconnected_at IS OLD.disconnected_at AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'disconnected'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.provider IS NOT OLD.provider
  OR NEW.created_at IS NOT OLD.created_at OR NEW.connected_at IS NOT OLD.connected_at
  OR NEW.version IS NOT OLD.version + 1
  OR (NEW.status = 'connected' AND OLD.status <> 'connected'
      AND NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)))
BEGIN SELECT RAISE(ABORT, 'invalid_integration_change'); END;

-- exchange_requests_completed_final: the original rule, applied unless every original column is unchanged.
DROP TRIGGER exchange_requests_completed_final;
CREATE TRIGGER exchange_requests_completed_final BEFORE UPDATE ON exchange_requests
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.client_request_id IS OLD.client_request_id AND NEW.request_hash IS OLD.request_hash AND NEW.status IS OLD.status AND NEW.claim IS OLD.claim AND NEW.conversation_id IS OLD.conversation_id AND NEW.user_message_id IS OLD.user_message_id AND NEW.reply_message_id IS OLD.reply_message_id AND NEW.context IS OLD.context AND NEW.error_code IS OLD.error_code AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'completed')
BEGIN SELECT RAISE(ABORT, 'request_completed'); END;

-- life_versions_append_only: the original rule, applied unless every original column is unchanged.
DROP TRIGGER life_versions_append_only;
CREATE TRIGGER life_versions_append_only BEFORE UPDATE ON life_entity_versions
WHEN NOT (NEW.id IS OLD.id AND NEW.entity_id IS OLD.entity_id AND NEW.user_id IS OLD.user_id AND NEW.version IS OLD.version AND NEW.title IS OLD.title AND NEW.details IS OLD.details AND NEW.note IS OLD.note AND NEW.evidence_kind IS OLD.evidence_kind AND NEW.confidence IS OLD.confidence AND NEW.source_type IS OLD.source_type AND NEW.source_ref IS OLD.source_ref AND NEW.basis IS OLD.basis AND NEW.effective_time IS OLD.effective_time AND NEW.effective_precision IS OLD.effective_precision AND NEW.end_time IS OLD.end_time AND NEW.recorded_at IS OLD.recorded_at AND NEW.change IS OLD.change AND NEW.created_at IS OLD.created_at AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.entity_id IS NOT OLD.entity_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.effective_time IS NOT OLD.effective_time OR NEW.effective_precision IS NOT OLD.effective_precision OR NEW.end_time IS NOT OLD.end_time
  OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.change IS NOT OLD.change OR NEW.created_at IS NOT OLD.created_at
  OR NEW.erased_at IS NULL
  OR NEW.title IS NOT '' OR NEW.details IS NOT '{}' OR NEW.note IS NOT NULL OR NEW.source_ref IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- The only state changes in this stage (all before any commit, all reversible):
--   plaintext -> backfilling; backfilling -> verified | plaintext (rollback); verified -> plaintext (rollback) | backfilling (resume).
CREATE TRIGGER encryption_state_transition BEFORE UPDATE ON encryption_state
WHEN NOT ((OLD.state = 'plaintext' AND NEW.state = 'backfilling')
       OR (OLD.state = 'backfilling' AND NEW.state IN ('verified', 'plaintext'))
       OR (OLD.state = 'verified' AND NEW.state IN ('plaintext', 'backfilling')))
  OR NEW.id IS NOT OLD.id
BEGIN SELECT RAISE(ABORT, 'invalid_encryption_state'); END;
