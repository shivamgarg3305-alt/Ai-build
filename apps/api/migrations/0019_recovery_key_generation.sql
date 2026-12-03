-- F10.3: replacing the offline recovery key (docs/ENCRYPTION.md section 10). Additive; no key, record or audit entry
-- changes.
--
-- A recovery key "generation" numbers the owner's recovery keys (1 = the one created at the setup ceremony). Replacing
-- the recovery key moves the hierarchy to generation g+1 with the new key's key-check value, and EVERY key version's
-- recovery copy to the copy wrapped under the new key, in ONE atomic batch. The rules below allow exactly that and
-- nothing else, so the stored hierarchy can never mix copies of two recovery keys:
--   * the hierarchy row may change only by advancing its generation by exactly 1 AND changing the recovery key-check
--     value; the canary, format, owner and creation time never change;
--   * a key version may change only by advancing to the hierarchy's current generation (exactly +1) with a NEW
--     recovery copy; its purpose, version, number, key-check value and owner never change;
--   * a new key version must be created at the hierarchy's current generation.
-- Loading also refuses any version whose generation differs from the hierarchy's (key-store.ts).

ALTER TABLE content_key_hierarchy ADD COLUMN recovery_generation INTEGER NOT NULL DEFAULT 1 CHECK (recovery_generation >= 1);
ALTER TABLE content_key_versions ADD COLUMN recovery_generation INTEGER NOT NULL DEFAULT 1 CHECK (recovery_generation >= 1);

DROP TRIGGER content_key_hierarchy_fixed;
CREATE TRIGGER content_key_hierarchy_fixed BEFORE UPDATE ON content_key_hierarchy
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.format IS NOT OLD.format OR NEW.canary IS NOT OLD.canary
  OR NEW.canary_mac IS NOT OLD.canary_mac OR NEW.created_at IS NOT OLD.created_at
  OR NEW.recovery_generation IS NOT OLD.recovery_generation + 1
  OR NEW.recovery_kcv IS OLD.recovery_kcv
BEGIN SELECT RAISE(ABORT, 'key_hierarchy_immutable'); END;

DROP TRIGGER content_key_versions_fixed;
CREATE TRIGGER content_key_versions_fixed BEFORE UPDATE ON content_key_versions
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.purpose IS NOT OLD.purpose OR NEW.version IS NOT OLD.version
  OR NEW.seq IS NOT OLD.seq OR NEW.kcv IS NOT OLD.kcv OR NEW.created_at IS NOT OLD.created_at
  OR NEW.recovery_generation IS NOT OLD.recovery_generation + 1
  OR NEW.recovery_generation IS NOT (SELECT recovery_generation FROM content_key_hierarchy WHERE user_id = NEW.user_id)
  OR NEW.recovery_copy IS OLD.recovery_copy
BEGIN SELECT RAISE(ABORT, 'key_version_immutable'); END;

DROP TRIGGER content_key_versions_new;
CREATE TRIGGER content_key_versions_new BEFORE INSERT ON content_key_versions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM content_key_hierarchy WHERE user_id = NEW.user_id)
  OR NEW.seq IS NOT (SELECT COALESCE(MAX(seq), 0) + 1 FROM content_key_versions WHERE user_id = NEW.user_id AND purpose = NEW.purpose)
  OR NEW.recovery_generation IS NOT (SELECT recovery_generation FROM content_key_hierarchy WHERE user_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'invalid_key_version'); END;
