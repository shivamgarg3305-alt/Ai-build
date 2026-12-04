-- F10.7: keyed lookup hashes kept current (docs/ENCRYPTION.md, F10.7). The same rule as 0021, for the six maintained
-- keyed hashes (src/crypto/encrypted-storage.ts, KEYED_HASH_REGISTRY), each computed from readable "driver" columns of
-- its own row:
--
--   state 'plaintext'                no keyed hash may be written.
--   state 'backfilling'/'verified'   a write that inserts a row, or changes any driver column, MUST write the row's new
--                                    hash in the same statement; a row with nothing to hash (an erased value) MUST have
--                                    none. Re-keying (a new hash, drivers unchanged) stays possible.
--
-- So no write can leave a stale lookup hash. The database cannot check the HMAC itself: the application computes it
-- with the owner's key and verifyBackfill recomputes every one. Driver comparisons are binary. Additive only.

CREATE TRIGGER users_keyed_hash_insert BEFORE INSERT ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.email_lookup IS NOT NULL
       ELSE (COALESCE(NEW.email, '') = '') <> (NEW.email_lookup IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER users_keyed_hash_update BEFORE UPDATE ON users
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.email_lookup IS NOT NULL AND NEW.email_lookup IS NOT OLD.email_lookup)
       ELSE ((COALESCE(NEW.email, '') = '') AND NEW.email_lookup IS NOT NULL AND (NEW.email_lookup IS NOT OLD.email_lookup OR (NEW.email IS NOT OLD.email COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.email, '') = '') AND (NEW.email IS NOT OLD.email COLLATE BINARY) AND (NEW.email_lookup IS NULL OR NEW.email_lookup IS OLD.email_lookup))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER memories_keyed_hash_insert BEFORE INSERT ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_mac IS NOT NULL OR NEW.subject_mac IS NOT NULL OR NEW.attribute_mac IS NOT NULL
       ELSE (COALESCE(NEW.search_text, '') = '') <> (NEW.content_mac IS NULL)
         OR (COALESCE(NEW.subject, '') = '') <> (NEW.subject_mac IS NULL)
         OR (COALESCE(NEW.attribute, '') = '') <> (NEW.attribute_mac IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER memories_keyed_hash_update BEFORE UPDATE ON memories
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_mac IS NOT NULL AND NEW.content_mac IS NOT OLD.content_mac) OR (NEW.subject_mac IS NOT NULL AND NEW.subject_mac IS NOT OLD.subject_mac) OR (NEW.attribute_mac IS NOT NULL AND NEW.attribute_mac IS NOT OLD.attribute_mac)
       ELSE ((COALESCE(NEW.search_text, '') = '') AND NEW.content_mac IS NOT NULL AND (NEW.content_mac IS NOT OLD.content_mac OR (NEW.search_text IS NOT OLD.search_text COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.search_text, '') = '') AND (NEW.search_text IS NOT OLD.search_text COLLATE BINARY) AND (NEW.content_mac IS NULL OR NEW.content_mac IS OLD.content_mac))
         OR ((COALESCE(NEW.subject, '') = '') AND NEW.subject_mac IS NOT NULL AND (NEW.subject_mac IS NOT OLD.subject_mac OR (NEW.subject IS NOT OLD.subject COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.subject, '') = '') AND (NEW.subject IS NOT OLD.subject COLLATE BINARY) AND (NEW.subject_mac IS NULL OR NEW.subject_mac IS OLD.subject_mac))
         OR ((COALESCE(NEW.attribute, '') = '') AND NEW.attribute_mac IS NOT NULL AND (NEW.attribute_mac IS NOT OLD.attribute_mac OR (NEW.attribute IS NOT OLD.attribute COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.attribute, '') = '') AND (NEW.attribute IS NOT OLD.attribute COLLATE BINARY) AND (NEW.attribute_mac IS NULL OR NEW.attribute_mac IS OLD.attribute_mac))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER integration_records_keyed_hash_insert BEFORE INSERT ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.external_id_mac IS NOT NULL OR NEW.content_mac IS NOT NULL
       ELSE (COALESCE(NEW.external_id, '') = '') <> (NEW.external_id_mac IS NULL)
         OR (NEW.content_hash IS NULL) <> (NEW.content_mac IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER integration_records_keyed_hash_update BEFORE UPDATE ON integration_records
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.external_id_mac IS NOT NULL AND NEW.external_id_mac IS NOT OLD.external_id_mac) OR (NEW.content_mac IS NOT NULL AND NEW.content_mac IS NOT OLD.content_mac)
       ELSE ((COALESCE(NEW.external_id, '') = '') AND NEW.external_id_mac IS NOT NULL AND (NEW.external_id_mac IS NOT OLD.external_id_mac OR (NEW.provider IS NOT OLD.provider COLLATE BINARY OR NEW.scope IS NOT OLD.scope COLLATE BINARY OR NEW.external_id IS NOT OLD.external_id COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.external_id, '') = '') AND (NEW.provider IS NOT OLD.provider COLLATE BINARY OR NEW.scope IS NOT OLD.scope COLLATE BINARY OR NEW.external_id IS NOT OLD.external_id COLLATE BINARY) AND (NEW.external_id_mac IS NULL OR NEW.external_id_mac IS OLD.external_id_mac))
         OR ((NEW.content_hash IS NULL) AND NEW.content_mac IS NOT NULL AND (NEW.content_mac IS NOT OLD.content_mac OR (NEW.kind IS NOT OLD.kind COLLATE BINARY OR NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.body IS NOT OLD.body COLLATE BINARY OR NEW.occurred_at IS NOT OLD.occurred_at COLLATE BINARY OR NEW.content_hash IS NOT OLD.content_hash COLLATE BINARY)))
         OR (NOT (NEW.content_hash IS NULL) AND (NEW.kind IS NOT OLD.kind COLLATE BINARY OR NEW.title IS NOT OLD.title COLLATE BINARY OR NEW.body IS NOT OLD.body COLLATE BINARY OR NEW.occurred_at IS NOT OLD.occurred_at COLLATE BINARY OR NEW.content_hash IS NOT OLD.content_hash COLLATE BINARY) AND (NEW.content_mac IS NULL OR NEW.content_mac IS OLD.content_mac))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

-- Final-state rules that refused ANY update of a tombstoned or superseded row (found in F10.7: the backfill could not
-- write, and rollback could not clear, an encrypted copy or keyed hash on such a row). Each keeps its original rule
-- verbatim, applied whenever any original column changes; only an update that changes nothing but the encrypted-copy
-- and keyed-hash columns (added by 0020) is let through, as migration 0020 did for six other rules.

-- memories_valid_update: the original rule, applied unless every original column is unchanged.
DROP TRIGGER memories_valid_update;
CREATE TRIGGER memories_valid_update BEFORE UPDATE ON memories
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.kind IS OLD.kind AND NEW.content IS OLD.content AND NEW.source_message_id IS OLD.source_message_id AND NEW.metadata IS OLD.metadata AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.deleted_at IS OLD.deleted_at AND NEW.status IS OLD.status AND NEW.version IS OLD.version AND NEW.excluded IS OLD.excluded AND NEW.subject IS OLD.subject AND NEW.attribute IS OLD.attribute AND NEW.search_text IS OLD.search_text AND NEW.last_claim IS OLD.last_claim AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.status IN ('rejected', 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.kind NOT IN ('fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson')
  OR NEW.excluded NOT IN (0, 1)
  OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
  OR (NEW.status IS NOT OLD.status AND NOT (
       (OLD.status = 'candidate' AND NEW.status IN ('active', 'rejected', 'deleted'))
    OR (OLD.status IN ('active', 'outdated', 'disputed') AND NEW.status IN ('active', 'outdated', 'disputed', 'deleted'))
  ))
  OR (NEW.status IN ('rejected', 'deleted') AND (NEW.content IS NOT '' OR NEW.search_text IS NOT '' OR NEW.erased_at IS NULL)))
BEGIN SELECT RAISE(ABORT, 'invalid_memory_change'); END;

-- life_links_change: the original rule, applied unless every original column is unchanged.
DROP TRIGGER life_links_change;
CREATE TRIGGER life_links_change BEFORE UPDATE ON life_links
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.from_kind IS OLD.from_kind AND NEW.from_id IS OLD.from_id AND NEW.to_kind IS OLD.to_kind AND NEW.to_id IS OLD.to_id AND NEW.relation IS OLD.relation AND NEW.status IS OLD.status AND NEW.evidence_kind IS OLD.evidence_kind AND NEW.confidence IS OLD.confidence AND NEW.source_type IS OLD.source_type AND NEW.source_ref IS OLD.source_ref AND NEW.note IS OLD.note AND NEW.basis IS OLD.basis AND NEW.supersedes IS OLD.supersedes AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at)
  AND (OLD.status = 'deleted' OR (OLD.status = 'superseded' AND NEW.status IS NOT 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.from_kind IS NOT OLD.from_kind OR NEW.from_id IS NOT OLD.from_id
  OR NEW.to_kind IS NOT OLD.to_kind OR NEW.to_id IS NOT OLD.to_id OR NEW.relation IS NOT OLD.relation
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.status <> 'deleted' AND (NEW.source_ref IS NOT OLD.source_ref OR NEW.note IS NOT OLD.note))
  OR (NEW.status = 'deleted' AND (NEW.source_ref IS NOT NULL OR NEW.note IS NOT NULL)))
BEGIN SELECT RAISE(ABORT, 'invalid_life_link_change'); END;

-- integration_records_change: the original rule, applied unless every original column is unchanged.
DROP TRIGGER integration_records_change;
CREATE TRIGGER integration_records_change BEFORE UPDATE ON integration_records
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.connection_id IS OLD.connection_id AND NEW.provider IS OLD.provider AND NEW.scope IS OLD.scope AND NEW.kind IS OLD.kind AND NEW.external_id IS OLD.external_id AND NEW.title IS OLD.title AND NEW.body IS OLD.body AND NEW.occurred_at IS OLD.occurred_at AND NEW.retrieved_at IS OLD.retrieved_at AND NEW.content_hash IS OLD.content_hash AND NEW.screening IS OLD.screening AND NEW.screening_rule IS OLD.screening_rule AND NEW.supersedes IS OLD.supersedes AND NEW.status IS OLD.status AND NEW.excluded IS OLD.excluded AND NEW.memory_id IS OLD.memory_id AND NEW.import_claim IS OLD.import_claim AND NEW.last_claim IS OLD.last_claim AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.erased_at IS OLD.erased_at)
  AND (OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.connection_id IS NOT OLD.connection_id
  OR NEW.provider IS NOT OLD.provider OR NEW.scope IS NOT OLD.scope OR NEW.kind IS NOT OLD.kind
  OR NEW.external_id IS NOT OLD.external_id OR NEW.retrieved_at IS NOT OLD.retrieved_at
  OR NEW.screening IS NOT OLD.screening OR NEW.screening_rule IS NOT OLD.screening_rule
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at OR NEW.import_claim IS NOT OLD.import_claim
  OR (NEW.status <> 'deleted' AND (NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR NEW.content_hash IS NOT OLD.content_hash OR NEW.occurred_at IS NOT OLD.occurred_at))
  OR (NEW.status IS NOT OLD.status AND NOT ((OLD.status = 'available' AND NEW.status IN ('superseded', 'deleted')) OR (OLD.status = 'superseded' AND NEW.status = 'deleted')))
  OR (OLD.memory_id IS NOT NULL AND NEW.memory_id IS NOT OLD.memory_id AND NEW.status <> 'deleted'))
BEGIN SELECT RAISE(ABORT, 'invalid_record_change'); END;
