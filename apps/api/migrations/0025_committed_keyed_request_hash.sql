-- F10.12 Stage C preparation (part 1). (1) Owner decision 1: after encryption commitment an exchange request is stored with its
-- KEYED hash only (replaces one rule of migration 0024). (2) Two new rules refuse derived search text on INSERT after
-- commitment. Additive otherwise: no table is rebuilt and no row is touched.
--
--   before commitment (encryption_commitment empty): exactly the 0024 rule: a request is inserted with its unkeyed
--                     request_hash and without request_hash_cleared_at (the 7-day retention then clears it).
--   after commitment: a request is inserted WITHOUT an unkeyed hash, WITH its request_mac, and recorded as cleared at
--                     its creation (request_hash_cleared_at = created_at, as the 0024 CHECK pairs them); an unkeyed
--                     hash is refused.

DROP TRIGGER exchange_requests_hash_insert;
CREATE TRIGGER exchange_requests_hash_insert BEFORE INSERT ON exchange_requests
WHEN CASE
       WHEN NEW.request_hash IS NOT NULL THEN NEW.request_hash_cleared_at IS NOT NULL OR EXISTS (SELECT 1 FROM encryption_commitment)
       ELSE NOT (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.request_mac IS NOT NULL AND NEW.request_hash_cleared_at IS NEW.created_at)
     END
BEGIN SELECT RAISE(ABORT, 'request_hash_required'); END;

-- Derived plaintext on INSERT after commitment (0024 covers UPDATE): a new memory or life entity never stores its search
-- text once committed (search is decrypt-and-match; the keyed hashes are kept).
CREATE TRIGGER memories_commitment_derived_insert BEFORE INSERT ON memories
WHEN EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.search_text IS NOT NULL AND NEW.search_text <> ''
BEGIN SELECT RAISE(ABORT, 'plaintext_after_commitment'); END;
CREATE TRIGGER life_entities_commitment_derived_insert BEFORE INSERT ON life_entities
WHEN EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.search_text IS NOT NULL AND NEW.search_text <> ''
BEGIN SELECT RAISE(ABORT, 'plaintext_after_commitment'); END;
