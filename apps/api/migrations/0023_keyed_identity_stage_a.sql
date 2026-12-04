-- F10.12 Stage A: plaintext-independent identity, additive only (docs/ENCRYPTION.md, F10.12).
--
-- Nothing here rebuilds a table, drops or changes an existing trigger, index or constraint, changes the encryption
-- state, or reads, rewrites or removes a plaintext value. The plaintext columns, their indexes and every existing
-- protection trigger stay exactly as they are and stay authoritative; this migration adds the keyed equivalents beside
-- them so that a later, separately approved stage can stop depending on the plaintext.
--
--   1. Preflight: refuses (the whole migration rolls back) with a precise report of row ids, never values, when an
--      existing keyed identity is duplicated or disagrees with its plaintext, or a stored email address is not in the
--      ASCII-only NOCASE-canonical form the email.v1 lookup hash relies on.
--   2. Keyed unique indexes mirroring the plaintext integration identities, and the keyed memory-key index.
--   3. action_requests.approval_token: the opaque single-use approval token of a payload revision (filled now for every
--      action that can still be approved).
--   4. Rules for the keyed hashes this stage starts maintaining: action_requests.payload_mac (from the stored type,
--      resource and payload, as migration 0022 for the other keyed hashes), action_approvals.payload_mac (always the
--      approved action's), exchange_requests.request_mac (written at claim time only), and the approval token.

-- ---- 1. preflight ---------------------------------------------------------------------------------------------------
CREATE TEMP TABLE f1012_preflight (report TEXT NOT NULL);
CREATE TEMP TRIGGER f1012_preflight_refuse BEFORE INSERT ON f1012_preflight
BEGIN SELECT RAISE(ABORT, 'f10.12_preflight_refused: ' || NEW.report); END;

INSERT INTO f1012_preflight (report)
SELECT report FROM (
  SELECT group_concat(problem, '; ') AS report FROM (
    -- email.v1 hashes the stored address byte for byte: it must be ASCII and contain no ASCII upper case, so that
    -- equal hashes <=> equal addresses <=> NOCASE-equal addresses.
    SELECT 'users.email not ASCII NOCASE-canonical: rows ' || group_concat(id, ',' ORDER BY id) AS problem
      FROM users WHERE email GLOB '*[^!-~]*' OR email GLOB '*[A-Z]*' HAVING COUNT(*) > 0
    UNION ALL
    SELECT 'users.email_lookup duplicated: rows ' || group_concat(id, ',' ORDER BY id)
      FROM users WHERE email_lookup IS NOT NULL GROUP BY email_lookup HAVING COUNT(*) > 1
    UNION ALL
    SELECT 'integration_records keyed version identity duplicated: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE status <> 'deleted' AND external_id_mac IS NOT NULL AND content_mac IS NOT NULL
      GROUP BY user_id, provider, scope, external_id_mac, content_mac HAVING COUNT(*) > 1
    UNION ALL
    SELECT 'integration_records keyed current identity duplicated: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE status = 'available' AND external_id_mac IS NOT NULL
      GROUP BY user_id, provider, scope, external_id_mac HAVING COUNT(*) > 1
    UNION ALL
    SELECT 'integration_records.external_id_mac shared by different identities: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE external_id_mac IS NOT NULL
      GROUP BY user_id, external_id_mac HAVING COUNT(DISTINCT provider || char(0) || scope || char(0) || external_id) > 1
    UNION ALL
    SELECT 'integration_records.external_id_mac differs for one identity and key version: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE external_id_mac IS NOT NULL
      GROUP BY user_id, provider, scope, external_id, substr(external_id_mac, 1, length(external_id_mac) - 64) HAVING COUNT(DISTINCT external_id_mac) > 1
    UNION ALL
    SELECT 'integration_records.content_mac shared by different content: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE content_mac IS NOT NULL
      GROUP BY user_id, content_mac HAVING COUNT(DISTINCT content_hash) > 1
    UNION ALL
    SELECT 'integration_records.content_mac differs for one content and key version: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM integration_records WHERE content_mac IS NOT NULL
      GROUP BY user_id, content_hash, substr(content_mac, 1, length(content_mac) - 64) HAVING COUNT(DISTINCT content_mac) > 1
    UNION ALL
    SELECT 'memories.subject_mac shared by different subjects: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE subject_mac IS NOT NULL GROUP BY user_id, subject_mac HAVING COUNT(DISTINCT subject) > 1
    UNION ALL
    SELECT 'memories.subject_mac differs for one subject and key version: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE subject_mac IS NOT NULL
      GROUP BY user_id, subject, substr(subject_mac, 1, length(subject_mac) - 64) HAVING COUNT(DISTINCT subject_mac) > 1
    UNION ALL
    SELECT 'memories.attribute_mac shared by different attributes: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE attribute_mac IS NOT NULL GROUP BY user_id, attribute_mac HAVING COUNT(DISTINCT attribute) > 1
    UNION ALL
    SELECT 'memories.attribute_mac differs for one attribute and key version: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE attribute_mac IS NOT NULL
      GROUP BY user_id, attribute, substr(attribute_mac, 1, length(attribute_mac) - 64) HAVING COUNT(DISTINCT attribute_mac) > 1
    UNION ALL
    SELECT 'memories.content_mac shared by different content: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE content_mac IS NOT NULL GROUP BY user_id, content_mac HAVING COUNT(DISTINCT search_text) > 1
    UNION ALL
    SELECT 'memories.content_mac differs for one content and key version: owner ' || user_id || ' rows ' || group_concat(id, ',' ORDER BY id)
      FROM memories WHERE content_mac IS NOT NULL
      GROUP BY user_id, search_text, substr(content_mac, 1, length(content_mac) - 64) HAVING COUNT(DISTINCT content_mac) > 1
  )
) WHERE report IS NOT NULL;

DROP TRIGGER temp.f1012_preflight_refuse;
DROP TABLE temp.f1012_preflight;

-- ---- 2. keyed identity indexes --------------------------------------------------------------------------------------
-- The keyed mirrors of idx_integration_records_version / _current (the external_id_mac input already binds provider and
-- scope; they are repeated so the index matches the plaintext one). Rows without a hash (state 'plaintext') are outside
-- them, and hashes under different key versions differ, so until the plaintext indexes go these never refuse anything
-- the plaintext indexes allow: they are as strict as the plaintext ones, never stricter.
CREATE UNIQUE INDEX idx_integration_records_version_mac ON integration_records(user_id, provider, scope, external_id_mac, content_mac)
  WHERE status <> 'deleted' AND external_id_mac IS NOT NULL AND content_mac IS NOT NULL;
CREATE UNIQUE INDEX idx_integration_records_current_mac ON integration_records(user_id, provider, scope, external_id_mac)
  WHERE status = 'available' AND external_id_mac IS NOT NULL;
-- Every version and tombstone of one provider item (erasure, deletion evidence).
CREATE INDEX idx_integration_records_identity_mac ON integration_records(user_id, external_id_mac) WHERE external_id_mac IS NOT NULL;
-- The keyed mirror of idx_memories_key (conflict detection by subject and attribute).
CREATE INDEX idx_memories_key_mac ON memories(user_id, subject_mac, attribute_mac);
-- users: idx_users_email_lookup (migration 0020) is already UNIQUE; the preflight above verified its input form.

-- ---- 3. approval tokens ---------------------------------------------------------------------------------------------
ALTER TABLE action_requests ADD COLUMN approval_token TEXT
  CHECK (approval_token IS NULL OR (length(approval_token) = 64 AND approval_token NOT GLOB '*[^0-9a-f]*'));
-- Every action that can still be approved gets a fresh token now (approved actions keep their approvals unchanged).
UPDATE action_requests SET approval_token = lower(hex(randomblob(32))) WHERE status IN ('proposed', 'prepared', 'awaiting_approval');
CREATE UNIQUE INDEX idx_action_requests_approval_token ON action_requests(approval_token) WHERE approval_token IS NOT NULL;

-- A new action starts with a token.
CREATE TRIGGER action_requests_token_insert BEFORE INSERT ON action_requests
WHEN NEW.approval_token IS NULL
BEGIN SELECT RAISE(ABORT, 'invalid_approval_token'); END;

-- A token changes only (a) to a new one with a new payload, or on entering 'prepared' / 'awaiting_approval', or (b) to
-- NULL when it is consumed by the approval. A payload change always brings a new token, an action awaiting approval
-- always has one, and approving always consumes it (single use).
CREATE TRIGGER action_requests_token_update BEFORE UPDATE ON action_requests
WHEN (NEW.approval_token IS NOT OLD.approval_token AND NOT (
        (NEW.approval_token IS NOT NULL AND (NEW.payload_hash IS NOT OLD.payload_hash OR NEW.payload IS NOT OLD.payload COLLATE BINARY
           OR (NEW.status IS NOT OLD.status AND NEW.status IN ('prepared', 'awaiting_approval'))))
     OR (OLD.status = 'awaiting_approval' AND NEW.status = 'approved' AND NEW.approval_token IS NULL)))
  OR ((NEW.payload_hash IS NOT OLD.payload_hash OR NEW.payload IS NOT OLD.payload COLLATE BINARY) AND (NEW.approval_token IS NULL OR NEW.approval_token IS OLD.approval_token))
  OR (NEW.status = 'awaiting_approval' AND NEW.approval_token IS NULL)
  OR (OLD.status = 'awaiting_approval' AND NEW.status = 'approved' AND NEW.approval_token IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'invalid_approval_token'); END;

-- ---- 4. keyed binding hashes ----------------------------------------------------------------------------------------
-- action_requests.payload_mac: the migration 0022 rule for its drivers (type, resource, payload).
CREATE TRIGGER action_requests_keyed_hash_insert BEFORE INSERT ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.payload_mac IS NOT NULL
       ELSE (COALESCE(NEW.payload, '') = '') <> (NEW.payload_mac IS NULL)
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER action_requests_keyed_hash_update BEFORE UPDATE ON action_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.payload_mac IS NOT NULL AND NEW.payload_mac IS NOT OLD.payload_mac)
       ELSE ((COALESCE(NEW.payload, '') = '') AND NEW.payload_mac IS NOT NULL AND (NEW.payload_mac IS NOT OLD.payload_mac OR (NEW.payload IS NOT OLD.payload COLLATE BINARY)))
         OR (NOT (COALESCE(NEW.payload, '') = '') AND (NEW.payload IS NOT OLD.payload COLLATE BINARY OR NEW.type IS NOT OLD.type COLLATE BINARY OR NEW.resource IS NOT OLD.resource COLLATE BINARY)
             AND (NEW.payload_mac IS NULL OR NEW.payload_mac IS OLD.payload_mac))
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

-- An approval carries exactly its action's payload_mac (NULL while the action has none).
CREATE TRIGGER action_approvals_mac_insert BEFORE INSERT ON action_approvals
WHEN NEW.payload_mac IS NOT (SELECT payload_mac FROM action_requests WHERE id = NEW.action_id)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

-- Later, only the action's hash of the SAME payload (backfill, re-keying), or none (rollback, which can only invalidate).
CREATE TRIGGER action_approvals_mac_update BEFORE UPDATE ON action_approvals
WHEN NEW.payload_mac IS NOT OLD.payload_mac AND NEW.payload_mac IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM action_requests WHERE id = NEW.action_id AND payload_hash = NEW.payload_hash AND payload_mac = NEW.payload_mac)
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

-- Approving and starting execution need an approval with the action's CURRENT payload_mac (the keyed counterpart of
-- the payload_hash rule in action_requests_transition, which stays).
CREATE TRIGGER action_requests_mac_binding BEFORE UPDATE ON action_requests
WHEN NEW.status IN ('approved', 'executing') AND NEW.status IS NOT OLD.status
  AND NOT EXISTS (SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_mac IS NEW.payload_mac)
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

-- exchange_requests.request_mac: written with the claim while encrypted storage is on (none in 'plaintext'); its input
-- is not stored, so it is never filled or changed later, only cleared (rollback).
CREATE TRIGGER exchange_requests_keyed_hash_insert BEFORE INSERT ON exchange_requests
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.request_mac IS NOT NULL
       ELSE NEW.request_mac IS NULL
     END
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;

CREATE TRIGGER exchange_requests_keyed_hash_update BEFORE UPDATE ON exchange_requests
WHEN NEW.request_mac IS NOT OLD.request_mac AND NEW.request_mac IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'keyed_hash_required'); END;
