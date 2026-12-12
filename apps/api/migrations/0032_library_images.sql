-- F6 (docs/LIBRARY.md): image originals (PNG, JPEG) in the knowledge library, with text read by local OCR.
--
-- An imported image keeps its ORIGINAL FILE exactly as PDF and Word files do (migration 0030): encrypted in
-- `original` / `original_ct` on version 1. Its type goes in a new column, `original_image_type`, because SQLite cannot
-- change the CHECK of `original_type` without a table rebuild (which needs the guarded maintenance path). Exactly one
-- of the two type columns names an original; both are cleared with everything else when the item is erased.
ALTER TABLE library_versions ADD COLUMN original_image_type TEXT CHECK (original_image_type IS NULL OR original_image_type IN ('image/png', 'image/jpeg'));

DROP TRIGGER library_versions_original_insert;
CREATE TRIGGER library_versions_original_insert BEFORE INSERT ON library_versions
WHEN (NEW.original IS NOT NULL OR NEW.original_ct IS NOT NULL OR NEW.original_type IS NOT NULL OR NEW.original_image_type IS NOT NULL)
  AND (NEW.version IS NOT 1 OR NEW.change IS NOT 'imported'
       OR (NEW.original_type IS NULL) = (NEW.original_image_type IS NULL)
       OR (NEW.original IS NULL AND NEW.original_ct IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_library_original'); END;
DROP TRIGGER library_versions_original_erased;
CREATE TRIGGER library_versions_original_erased BEFORE UPDATE ON library_versions
WHEN NEW.erased_at IS NOT NULL AND (NEW.original IS NOT NULL OR NEW.original_ct IS NOT NULL OR NEW.original_type IS NOT NULL OR NEW.original_image_type IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

DROP TRIGGER library_versions_append_only;
CREATE TRIGGER library_versions_append_only BEFORE UPDATE ON library_versions
WHEN OLD.erased_at IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.item_id IS NOT OLD.item_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.change IS NOT OLD.change OR (NEW.original_type IS NOT OLD.original_type AND NEW.erased_at IS NULL) OR (NEW.original_image_type IS NOT OLD.original_image_type AND NEW.erased_at IS NULL) OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.recorded_at IS NOT OLD.recorded_at
  OR (NEW.erased_at IS NULL AND (
        ((NEW.content IS NOT OLD.content) AND NOT (OLD.content IS NOT NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND NEW.content_ct IS OLD.content_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR ((NEW.source_name IS NOT OLD.source_name) AND NOT (OLD.source_name IS NOT NULL AND NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL AND NEW.source_name_ct IS OLD.source_name_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR ((NEW.original IS NOT OLD.original) AND NOT (OLD.original IS NOT NULL AND NEW.original IS NULL AND NEW.original_ct IS NOT NULL AND NEW.original_ct IS OLD.original_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)
     OR (OLD.source_name IS NULL AND OLD.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct)
     OR (OLD.original IS NULL AND OLD.original_ct IS NOT NULL AND NEW.original_ct IS NOT OLD.original_ct)))
  OR (NEW.erased_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM library_items WHERE id = NEW.item_id AND status = 'deleted'))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
