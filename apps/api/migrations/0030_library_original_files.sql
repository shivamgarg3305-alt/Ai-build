-- F6: PDF and Word (.docx) documents in the knowledge library (docs/LIBRARY.md).
--
-- The stored, searchable content of such an item is the text extracted from it (media_type stays 'text/plain', which
-- is what the content is). The ORIGINAL FILE is kept, encrypted like every other personal field, on version 1 of the
-- item: `original` (base64; plaintext copy only until the encryption commitment) and `original_ct`, with its type.
-- Encrypted values are limited to 1 MiB (ENCRYPTION.md section 4), so an original file is at most 768 KiB.
--
-- The rules follow source_name's exactly (append-only, dual-write, purge-tolerant after commitment), generated from
-- migration 0028's triggers and reviewed. Erasing an item clears the original with everything else.
ALTER TABLE library_versions ADD COLUMN original TEXT;
ALTER TABLE library_versions ADD COLUMN original_ct TEXT CHECK (original_ct IS NULL OR original_ct LIKE 'enc:v1:%');
ALTER TABLE library_versions ADD COLUMN original_type TEXT
  CHECK (original_type IS NULL OR original_type IN ('application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));

-- An original belongs only to version 1 of an imported document, always with its type; a type never without a file.
CREATE TRIGGER library_versions_original_insert BEFORE INSERT ON library_versions
WHEN (NEW.original IS NOT NULL OR NEW.original_ct IS NOT NULL OR NEW.original_type IS NOT NULL)
  AND (NEW.version IS NOT 1 OR NEW.change IS NOT 'imported' OR NEW.original_type IS NULL OR (NEW.original IS NULL AND NEW.original_ct IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_library_original'); END;
-- Erasure leaves nothing of the original behind.
CREATE TRIGGER library_versions_original_erased BEFORE UPDATE ON library_versions
WHEN NEW.erased_at IS NOT NULL AND (NEW.original IS NOT NULL OR NEW.original_ct IS NOT NULL OR NEW.original_type IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

DROP TRIGGER library_versions_append_only;
CREATE TRIGGER library_versions_append_only BEFORE UPDATE ON library_versions
WHEN OLD.erased_at IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.item_id IS NOT OLD.item_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.change IS NOT OLD.change OR (NEW.original_type IS NOT OLD.original_type AND NEW.erased_at IS NULL) OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.recorded_at IS NOT OLD.recorded_at
  OR (NEW.erased_at IS NULL AND (
        ((NEW.content IS NOT OLD.content) AND NOT (OLD.content IS NOT NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND NEW.content_ct IS OLD.content_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR ((NEW.source_name IS NOT OLD.source_name) AND NOT (OLD.source_name IS NOT NULL AND NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL AND NEW.source_name_ct IS OLD.source_name_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR ((NEW.original IS NOT OLD.original) AND NOT (OLD.original IS NOT NULL AND NEW.original IS NULL AND NEW.original_ct IS NOT NULL AND NEW.original_ct IS OLD.original_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)
     OR (OLD.source_name IS NULL AND OLD.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct)
     OR (OLD.original IS NULL AND OLD.original_ct IS NOT NULL AND NEW.original_ct IS NOT OLD.original_ct)))
  OR (NEW.erased_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM library_items WHERE id = NEW.item_id AND status = 'deleted'))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
DROP TRIGGER library_versions_dual_write_insert;
CREATE TRIGGER library_versions_dual_write_insert BEFORE INSERT ON library_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.source_name_ct IS NOT NULL OR NEW.original_ct IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '')
         OR (NOT (NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND (COALESCE(NEW.source_name, '') = '') <> (NEW.source_name_ct IS NULL))
         OR ((NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_name IS NOT NULL AND NEW.source_name <> '')
         OR (NOT (NEW.original IS NULL AND NEW.original_ct IS NOT NULL) AND (COALESCE(NEW.original, '') = '') <> (NEW.original_ct IS NULL))
         OR ((NEW.original IS NULL AND NEW.original_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.original IS NOT NULL AND NEW.original <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
DROP TRIGGER library_versions_dual_write_update;
CREATE TRIGGER library_versions_dual_write_update BEFORE UPDATE ON library_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct) OR (NEW.original_ct IS NOT NULL AND NEW.original_ct IS NOT OLD.original_ct)
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '' AND NEW.content_ct IS NOT NULL AND (NEW.content_ct IS NOT OLD.content_ct OR (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT (COALESCE(NEW.content, '') = '') AND (NEW.content IS NOT OLD.content COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.content_ct IS NULL OR NEW.content_ct IS OLD.content_ct)))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.content IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.version IS NOT OLD.version AND NEW.content_ct IS OLD.content_ct)))
         OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '' AND NEW.content IS NOT OLD.content COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND (COALESCE(NEW.source_name, '') = '' AND NEW.source_name_ct IS NOT NULL AND (NEW.source_name_ct IS NOT OLD.source_name_ct OR (NEW.source_name IS NOT OLD.source_name COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND (NOT (COALESCE(NEW.source_name, '') = '') AND (NEW.source_name IS NOT OLD.source_name COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.source_name_ct IS NULL OR NEW.source_name_ct IS OLD.source_name_ct)))
         OR ((NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.source_name IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct) OR (NEW.version IS NOT OLD.version AND NEW.source_name_ct IS OLD.source_name_ct)))
         OR (OLD.source_name IS NULL AND OLD.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_name IS NOT NULL AND NEW.source_name <> '' AND NEW.source_name IS NOT OLD.source_name COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
         OR (NOT (NEW.original IS NULL AND NEW.original_ct IS NOT NULL) AND (COALESCE(NEW.original, '') = '' AND NEW.original_ct IS NOT NULL AND (NEW.original_ct IS NOT OLD.original_ct OR (NEW.original IS NOT OLD.original COLLATE BINARY OR NEW.version IS NOT OLD.version))))
         OR (NOT (NEW.original IS NULL AND NEW.original_ct IS NOT NULL) AND (NOT (COALESCE(NEW.original, '') = '') AND (NEW.original IS NOT OLD.original COLLATE BINARY OR NEW.version IS NOT OLD.version) AND (NEW.original_ct IS NULL OR NEW.original_ct IS OLD.original_ct)))
         OR ((NEW.original IS NULL AND NEW.original_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.original IS NOT NULL AND NEW.original_ct IS NOT OLD.original_ct) OR (NEW.version IS NOT OLD.version AND NEW.original_ct IS OLD.original_ct)))
         OR (OLD.original IS NULL AND OLD.original_ct IS NOT NULL AND NEW.original_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.original IS NOT NULL AND NEW.original <> '' AND NEW.original IS NOT OLD.original COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
