-- F10.6: dual-write enforcement (docs/ENCRYPTION.md, F10.6). Plaintext stays the source of truth; this migration
-- makes the database itself refuse any write that would let the plaintext and its encrypted copy disagree:
--
--   state 'plaintext'                no encrypted value may be written (nothing is encrypted while encryption is off).
--   state 'backfilling'/'verified'   a write that inserts a value, changes a value, or changes the record version the
--                                    value is bound to MUST write a new encrypted copy in the same statement; a value
--                                    that becomes empty (NULL or '', erasure) MUST clear its encrypted copy.
--
-- So an application path that forgets dual-write fails (nothing is written) instead of leaving a stale copy. The
-- database cannot check the cryptography itself: that a copy decrypts to its plaintext is checked by the application
-- before every write and by verifyBackfill. Plaintext comparisons are binary (users.email is NOCASE: a case-only change
-- still needs a new copy). Additive only: no data, no existing rule or trigger is changed.

CREATE TRIGGER users_dual_write_insert BEFORE INSERT ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.email_ct IS NOT NULL OR NEW.display_name_ct IS NOT NULL
       ELSE (COALESCE(NEW.email, '') = '') <> (NEW.email_ct IS NULL)
         OR (COALESCE(NEW.display_name, '') = '') <> (NEW.display_name_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER users_dual_write_update BEFORE UPDATE ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.email_ct IS NOT NULL AND NEW.email_ct IS NOT OLD.email_ct) OR (NEW.display_name_ct IS NOT NULL AND NEW.display_name_ct IS NOT OLD.display_name_ct)
       ELSE (COALESCE(NEW.email, '') = '' AND NEW.email_ct IS NOT NULL AND (NEW.email_ct IS NOT OLD.email_ct OR (NEW.email IS NOT OLD.email COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.email, '') = '') AND (NEW.email IS NOT OLD.email COLLATE BINARY) AND (NEW.email_ct IS NULL OR NEW.email_ct IS OLD.email_ct))
         OR (COALESCE(NEW.display_name, '') = '' AND NEW.display_name_ct IS NOT NULL AND (NEW.display_name_ct IS NOT OLD.display_name_ct OR (NEW.display_name IS NOT OLD.display_name COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.display_name, '') = '') AND (NEW.display_name IS NOT OLD.display_name COLLATE BINARY) AND (NEW.display_name_ct IS NULL OR NEW.display_name_ct IS OLD.display_name_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER sessions_dual_write_insert BEFORE INSERT ON sessions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.device_label_ct IS NOT NULL
       ELSE (COALESCE(NEW.device_label, '') = '') <> (NEW.device_label_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER sessions_dual_write_update BEFORE UPDATE ON sessions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.device_label_ct IS NOT NULL AND NEW.device_label_ct IS NOT OLD.device_label_ct)
       ELSE (COALESCE(NEW.device_label, '') = '' AND NEW.device_label_ct IS NOT NULL AND (NEW.device_label_ct IS NOT OLD.device_label_ct OR (NEW.device_label IS NOT OLD.device_label COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.device_label, '') = '') AND (NEW.device_label IS NOT OLD.device_label COLLATE BINARY) AND (NEW.device_label_ct IS NULL OR NEW.device_label_ct IS OLD.device_label_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER trusted_devices_dual_write_insert BEFORE INSERT ON trusted_devices
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.label_ct IS NOT NULL
       ELSE (COALESCE(NEW.label, '') = '') <> (NEW.label_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER trusted_devices_dual_write_update BEFORE UPDATE ON trusted_devices
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.label_ct IS NOT NULL AND NEW.label_ct IS NOT OLD.label_ct)
       ELSE (COALESCE(NEW.label, '') = '' AND NEW.label_ct IS NOT NULL AND (NEW.label_ct IS NOT OLD.label_ct OR (NEW.label IS NOT OLD.label COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.label, '') = '') AND (NEW.label IS NOT OLD.label COLLATE BINARY) AND (NEW.label_ct IS NULL OR NEW.label_ct IS OLD.label_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER conversations_dual_write_insert BEFORE INSERT ON conversations
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER conversations_dual_write_update BEFORE UPDATE ON conversations
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER messages_dual_write_insert BEFORE INSERT ON messages
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL
       ELSE (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER messages_dual_write_update BEFORE UPDATE ON messages
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)
       ELSE (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER user_preferences_dual_write_insert BEFORE INSERT ON user_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.text_ct IS NOT NULL
       ELSE (COALESCE(NEW.text, '') = '') <> (NEW.text_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER user_preferences_dual_write_update BEFORE UPDATE ON user_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)
       ELSE (COALESCE(NEW.text, '') = '' AND NEW.text_ct IS NOT NULL AND (NEW.text_ct IS NOT OLD.text_ct OR (NEW.text IS NOT OLD.text COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.text, '') = '') AND (NEW.text IS NOT OLD.text COLLATE BINARY) AND (NEW.text_ct IS NULL OR NEW.text_ct IS OLD.text_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER personality_settings_dual_write_insert BEFORE INSERT ON personality_settings
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.settings_ct IS NOT NULL
       ELSE (COALESCE(NEW.settings, '') = '') <> (NEW.settings_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER personality_settings_dual_write_update BEFORE UPDATE ON personality_settings
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.settings_ct IS NOT NULL AND NEW.settings_ct IS NOT OLD.settings_ct)
       ELSE (COALESCE(NEW.settings, '') = '' AND NEW.settings_ct IS NOT NULL AND (NEW.settings_ct IS NOT OLD.settings_ct OR (NEW.settings IS NOT OLD.settings COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.settings, '') = '') AND (NEW.settings IS NOT OLD.settings COLLATE BINARY) AND (NEW.settings_ct IS NULL OR NEW.settings_ct IS OLD.settings_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER notification_preferences_dual_write_insert BEFORE INSERT ON notification_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.preferences_ct IS NOT NULL
       ELSE (COALESCE(NEW.preferences, '') = '') <> (NEW.preferences_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER notification_preferences_dual_write_update BEFORE UPDATE ON notification_preferences
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.preferences_ct IS NOT NULL AND NEW.preferences_ct IS NOT OLD.preferences_ct)
       ELSE (COALESCE(NEW.preferences, '') = '' AND NEW.preferences_ct IS NOT NULL AND (NEW.preferences_ct IS NOT OLD.preferences_ct OR (NEW.preferences IS NOT OLD.preferences COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.preferences, '') = '') AND (NEW.preferences IS NOT OLD.preferences COLLATE BINARY) AND (NEW.preferences_ct IS NULL OR NEW.preferences_ct IS OLD.preferences_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER memories_dual_write_insert BEFORE INSERT ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.subject_ct IS NOT NULL OR NEW.attribute_ct IS NOT NULL OR NEW.metadata_ct IS NOT NULL
       ELSE (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL)
         OR (COALESCE(NEW.subject, '') = '') <> (NEW.subject_ct IS NULL)
         OR (COALESCE(NEW.attribute, '') = '') <> (NEW.attribute_ct IS NULL)
         OR (COALESCE(NEW.metadata, '') = '') <> (NEW.metadata_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER memories_dual_write_update BEFORE UPDATE ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.subject_ct IS NOT NULL AND NEW.subject_ct IS NOT OLD.subject_ct) OR (NEW.attribute_ct IS NOT NULL AND NEW.attribute_ct IS NOT OLD.attribute_ct) OR (NEW.metadata_ct IS NOT NULL AND NEW.metadata_ct IS NOT OLD.metadata_ct)
       ELSE (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct))
         OR (COALESCE(NEW.subject, '') = '' AND NEW.subject_ct IS NOT NULL AND (NEW.subject_ct IS NOT OLD.subject_ct OR (NEW.subject IS NOT OLD.subject COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.subject, '') = '') AND (NEW.subject IS NOT OLD.subject COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.subject_ct IS NULL OR NEW.subject_ct IS OLD.subject_ct))
         OR (COALESCE(NEW.attribute, '') = '' AND NEW.attribute_ct IS NOT NULL AND (NEW.attribute_ct IS NOT OLD.attribute_ct OR (NEW.attribute IS NOT OLD.attribute COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.attribute, '') = '') AND (NEW.attribute IS NOT OLD.attribute COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.attribute_ct IS NULL OR NEW.attribute_ct IS OLD.attribute_ct))
         OR (COALESCE(NEW.metadata, '') = '' AND NEW.metadata_ct IS NOT NULL AND (NEW.metadata_ct IS NOT OLD.metadata_ct OR (NEW.metadata IS NOT OLD.metadata COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.metadata, '') = '') AND (NEW.metadata IS NOT OLD.metadata COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.metadata_ct IS NULL OR NEW.metadata_ct IS OLD.metadata_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER memory_versions_dual_write_insert BEFORE INSERT ON memory_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL OR NEW.reason_ct IS NOT NULL
       ELSE (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL)
         OR (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL)
         OR (COALESCE(NEW.reason, '') = '') <> (NEW.reason_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER memory_versions_dual_write_update BEFORE UPDATE ON memory_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct) OR (NEW.reason_ct IS NOT NULL AND NEW.reason_ct IS NOT OLD.reason_ct)
       ELSE (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct))
         OR (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct))
         OR (COALESCE(NEW.reason, '') = '' AND NEW.reason_ct IS NOT NULL AND (NEW.reason_ct IS NOT OLD.reason_ct OR (NEW.reason IS NOT OLD.reason COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.reason, '') = '') AND (NEW.reason IS NOT OLD.reason COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.reason_ct IS NULL OR NEW.reason_ct IS OLD.reason_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_entities_dual_write_insert BEFORE INSERT ON life_entities
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_entities_dual_write_update BEFORE UPDATE ON life_entities
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_entity_versions_dual_write_insert BEFORE INSERT ON life_entity_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL OR NEW.details_ct IS NOT NULL OR NEW.note_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL
       ELSE (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL)
         OR (COALESCE(NEW.details, '') = '') <> (NEW.details_ct IS NULL)
         OR (COALESCE(NEW.note, '') = '') <> (NEW.note_ct IS NULL)
         OR (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_entity_versions_dual_write_update BEFORE UPDATE ON life_entity_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.details_ct IS NOT NULL AND NEW.details_ct IS NOT OLD.details_ct) OR (NEW.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)
       ELSE (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct))
         OR (COALESCE(NEW.details, '') = '' AND NEW.details_ct IS NOT NULL AND (NEW.details_ct IS NOT OLD.details_ct OR (NEW.details IS NOT OLD.details COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.details, '') = '') AND (NEW.details IS NOT OLD.details COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.details_ct IS NULL OR NEW.details_ct IS OLD.details_ct))
         OR (COALESCE(NEW.note, '') = '' AND NEW.note_ct IS NOT NULL AND (NEW.note_ct IS NOT OLD.note_ct OR (NEW.note IS NOT OLD.note COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.note, '') = '') AND (NEW.note IS NOT OLD.note COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.note_ct IS NULL OR NEW.note_ct IS OLD.note_ct))
         OR (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version)))
         OR (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_links_dual_write_insert BEFORE INSERT ON life_links
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.note_ct IS NOT NULL OR NEW.source_ref_ct IS NOT NULL
       ELSE (COALESCE(NEW.note, '') = '') <> (NEW.note_ct IS NULL)
         OR (COALESCE(NEW.source_ref, '') = '') <> (NEW.source_ref_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER life_links_dual_write_update BEFORE UPDATE ON life_links
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.note_ct IS NOT NULL AND NEW.note_ct IS NOT OLD.note_ct) OR (NEW.source_ref_ct IS NOT NULL AND NEW.source_ref_ct IS NOT OLD.source_ref_ct)
       ELSE (COALESCE(NEW.note, '') = '' AND NEW.note_ct IS NOT NULL AND (NEW.note_ct IS NOT OLD.note_ct OR (NEW.note IS NOT OLD.note COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.note, '') = '') AND (NEW.note IS NOT OLD.note COLLATE BINARY) AND (NEW.note_ct IS NULL OR NEW.note_ct IS OLD.note_ct))
         OR (COALESCE(NEW.source_ref, '') = '' AND NEW.source_ref_ct IS NOT NULL AND (NEW.source_ref_ct IS NOT OLD.source_ref_ct OR (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.source_ref, '') = '') AND (NEW.source_ref IS NOT OLD.source_ref COLLATE BINARY) AND (NEW.source_ref_ct IS NULL OR NEW.source_ref_ct IS OLD.source_ref_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER integration_records_dual_write_insert BEFORE INSERT ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL OR NEW.body_ct IS NOT NULL OR NEW.external_id_ct IS NOT NULL
       ELSE (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL)
         OR (COALESCE(NEW.body, '') = '') <> (NEW.body_ct IS NULL)
         OR (COALESCE(NEW.external_id, '') = '') <> (NEW.external_id_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER integration_records_dual_write_update BEFORE UPDATE ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct) OR (NEW.body_ct IS NOT NULL AND NEW.body_ct IS NOT OLD.body_ct) OR (NEW.external_id_ct IS NOT NULL AND NEW.external_id_ct IS NOT OLD.external_id_ct)
       ELSE (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct))
         OR (COALESCE(NEW.body, '') = '' AND NEW.body_ct IS NOT NULL AND (NEW.body_ct IS NOT OLD.body_ct OR (NEW.body IS NOT OLD.body COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.body, '') = '') AND (NEW.body IS NOT OLD.body COLLATE BINARY) AND (NEW.body_ct IS NULL OR NEW.body_ct IS OLD.body_ct))
         OR (COALESCE(NEW.external_id, '') = '' AND NEW.external_id_ct IS NOT NULL AND (NEW.external_id_ct IS NOT OLD.external_id_ct OR (NEW.external_id IS NOT OLD.external_id COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.external_id, '') = '') AND (NEW.external_id IS NOT OLD.external_id COLLATE BINARY) AND (NEW.external_id_ct IS NULL OR NEW.external_id_ct IS OLD.external_id_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER integration_connections_dual_write_insert BEFORE INSERT ON integration_connections
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.credential_ref_ct IS NOT NULL
       ELSE (COALESCE(NEW.credential_ref, '') = '') <> (NEW.credential_ref_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER integration_connections_dual_write_update BEFORE UPDATE ON integration_connections
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS NOT OLD.credential_ref_ct)
       ELSE (COALESCE(NEW.credential_ref, '') = '' AND NEW.credential_ref_ct IS NOT NULL AND (NEW.credential_ref_ct IS NOT OLD.credential_ref_ct OR (NEW.credential_ref IS NOT OLD.credential_ref COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.credential_ref, '') = '') AND (NEW.credential_ref IS NOT OLD.credential_ref COLLATE BINARY) AND (NEW.credential_ref_ct IS NULL OR NEW.credential_ref_ct IS OLD.credential_ref_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER action_requests_dual_write_insert BEFORE INSERT ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.payload_ct IS NOT NULL OR NEW.summary_ct IS NOT NULL OR NEW.purpose_ct IS NOT NULL OR NEW.result_ct IS NOT NULL
       ELSE (COALESCE(NEW.payload, '') = '') <> (NEW.payload_ct IS NULL)
         OR (COALESCE(NEW.summary, '') = '') <> (NEW.summary_ct IS NULL)
         OR (COALESCE(NEW.purpose, '') = '') <> (NEW.purpose_ct IS NULL)
         OR (COALESCE(NEW.result, '') = '') <> (NEW.result_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER action_requests_dual_write_update BEFORE UPDATE ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.payload_ct IS NOT NULL AND NEW.payload_ct IS NOT OLD.payload_ct) OR (NEW.summary_ct IS NOT NULL AND NEW.summary_ct IS NOT OLD.summary_ct) OR (NEW.purpose_ct IS NOT NULL AND NEW.purpose_ct IS NOT OLD.purpose_ct) OR (NEW.result_ct IS NOT NULL AND NEW.result_ct IS NOT OLD.result_ct)
       ELSE (COALESCE(NEW.payload, '') = '' AND NEW.payload_ct IS NOT NULL AND (NEW.payload_ct IS NOT OLD.payload_ct OR (NEW.payload IS NOT OLD.payload COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.payload, '') = '') AND (NEW.payload IS NOT OLD.payload COLLATE BINARY) AND (NEW.payload_ct IS NULL OR NEW.payload_ct IS OLD.payload_ct))
         OR (COALESCE(NEW.summary, '') = '' AND NEW.summary_ct IS NOT NULL AND (NEW.summary_ct IS NOT OLD.summary_ct OR (NEW.summary IS NOT OLD.summary COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.summary, '') = '') AND (NEW.summary IS NOT OLD.summary COLLATE BINARY) AND (NEW.summary_ct IS NULL OR NEW.summary_ct IS OLD.summary_ct))
         OR (COALESCE(NEW.purpose, '') = '' AND NEW.purpose_ct IS NOT NULL AND (NEW.purpose_ct IS NOT OLD.purpose_ct OR (NEW.purpose IS NOT OLD.purpose COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.purpose, '') = '') AND (NEW.purpose IS NOT OLD.purpose COLLATE BINARY) AND (NEW.purpose_ct IS NULL OR NEW.purpose_ct IS OLD.purpose_ct))
         OR (COALESCE(NEW.result, '') = '' AND NEW.result_ct IS NOT NULL AND (NEW.result_ct IS NOT OLD.result_ct OR (NEW.result IS NOT OLD.result COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.result, '') = '') AND (NEW.result IS NOT OLD.result COLLATE BINARY) AND (NEW.result_ct IS NULL OR NEW.result_ct IS OLD.result_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER operator_sandbox_items_dual_write_insert BEFORE INSERT ON operator_sandbox_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

CREATE TRIGGER operator_sandbox_items_dual_write_update BEFORE UPDATE ON operator_sandbox_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
