-- Family legacy, slice 1 (docs/FAMILY.md): the owner's per-record sharing classification. Every memory and life record is
-- PRIVATE unless the owner marks it shareable with family ('family'). It is a classification only: no family access
-- exists yet, so nothing is shown to anyone but the owner. Readable metadata (no content; ENCRYPTION.md section 8: R).
-- Added columns with a constant default: every existing row becomes 'private'. Nothing else changes.

ALTER TABLE memories ADD COLUMN sharing TEXT NOT NULL DEFAULT 'private' CHECK (sharing IN ('private', 'family'));
ALTER TABLE life_entities ADD COLUMN sharing TEXT NOT NULL DEFAULT 'private' CHECK (sharing IN ('private', 'family'));

-- An erased record (tombstone) is never shareable: erasure sets it back to private in the same statement.
CREATE TRIGGER memories_sharing_tombstone BEFORE UPDATE ON memories
WHEN NEW.erased_at IS NOT NULL AND NEW.sharing <> 'private'
BEGIN SELECT RAISE(ABORT, 'sharing_on_erased_record'); END;
CREATE TRIGGER life_entities_sharing_tombstone BEFORE UPDATE ON life_entities
WHEN NEW.erased_at IS NOT NULL AND NEW.sharing <> 'private'
BEGIN SELECT RAISE(ABORT, 'sharing_on_erased_record'); END;
-- New records start private.
CREATE TRIGGER memories_sharing_insert BEFORE INSERT ON memories
WHEN NEW.sharing <> 'private'
BEGIN SELECT RAISE(ABORT, 'sharing_starts_private'); END;
CREATE TRIGGER life_entities_sharing_insert BEFORE INSERT ON life_entities
WHEN NEW.sharing <> 'private'
BEGIN SELECT RAISE(ABORT, 'sharing_starts_private'); END;
