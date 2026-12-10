-- F6 (EVIE Main Plan: "notes and document ingestion with sources for every chunk; knowledge library"; docs/LIBRARY.md):
-- the owner's knowledge library. A library item is a NOTE the owner wrote or a DOCUMENT the owner imported (UTF-8 text
-- or Markdown). Its text is kept in append-only versions: version 1 is the original exactly as written or imported, and
-- a correction adds a version without changing earlier ones. Parts (chunks) are derived deterministically from a
-- version's text, so every excerpt names its item, version, part and line range.
--
-- Encryption (ENCRYPTION.md section 8): the title, the version text and the original file name are E (the same
-- dual-write, purge and commitment rules as conversations.title and memory_versions, generated from them).
-- Deletion is a tombstone (text, title and file name erased in the same statements) and is journaled.

CREATE TABLE library_items (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL CHECK (kind IN ('note', 'document')),
  title       TEXT CHECK (title IS NULL OR length(title) <= 200),
  media_type  TEXT NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown')),
  status      TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  version     INTEGER NOT NULL CHECK (version >= 1),
  excluded    INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  erased_at   TEXT,
  title_ct    TEXT CHECK (title_ct IS NULL OR title_ct LIKE 'enc:v1:%'),
  CHECK ((status = 'deleted') = (erased_at IS NOT NULL)),
  CHECK (title IS NOT NULL OR title_ct IS NOT NULL),
  CHECK (status = 'active' OR (title = '' AND title_ct IS NULL))
);
CREATE INDEX idx_library_items_user ON library_items(user_id, updated_at);

CREATE TABLE library_versions (
  id           TEXT PRIMARY KEY,
  item_id      TEXT NOT NULL REFERENCES library_items(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  version      INTEGER NOT NULL CHECK (version >= 1),
  content      TEXT,
  -- The original file name of an imported document (version 1 only); NULL for notes and corrections.
  source_name  TEXT,
  change       TEXT NOT NULL CHECK (change IN ('created', 'imported', 'corrected')),
  size_bytes   INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 1048576),
  recorded_at  TEXT NOT NULL,
  erased_at    TEXT,
  content_ct     TEXT CHECK (content_ct IS NULL OR content_ct LIKE 'enc:v1:%'),
  source_name_ct TEXT CHECK (source_name_ct IS NULL OR source_name_ct LIKE 'enc:v1:%'),
  UNIQUE (item_id, version),
  CHECK (content IS NOT NULL OR content_ct IS NOT NULL),
  CHECK (erased_at IS NULL OR (content = '' AND content_ct IS NULL AND source_name IS NULL AND source_name_ct IS NULL))
);

-- Only the bound owner's items; created active at version 1, never erased at creation.
CREATE TRIGGER library_items_owner_only BEFORE INSERT ON library_items
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active' OR NEW.version IS NOT 1 OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_library_item'); END;
CREATE TRIGGER library_items_no_delete BEFORE DELETE ON library_items
BEGIN SELECT RAISE(ABORT, 'library_tombstone_required'); END;
-- Identity and kind never change; the version only moves forward by one; a deleted item is final.
CREATE TRIGGER library_items_change BEFORE UPDATE ON library_items
WHEN OLD.status = 'deleted' OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.kind IS NOT OLD.kind OR NEW.media_type IS NOT OLD.media_type
  OR NEW.created_at IS NOT OLD.created_at OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
BEGIN SELECT RAISE(ABORT, 'invalid_library_change'); END;
-- Versions: the next number, for a live item of the same owner; append-only except erasure with the item.
CREATE TRIGGER library_versions_insert BEFORE INSERT ON library_versions
WHEN NOT EXISTS (SELECT 1 FROM library_items WHERE id = NEW.item_id AND user_id = NEW.user_id AND status = 'active')
  OR NEW.version IS NOT (SELECT COALESCE(MAX(version), 0) + 1 FROM library_versions WHERE item_id = NEW.item_id) OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_library_version'); END;
CREATE TRIGGER library_versions_no_delete BEFORE DELETE ON library_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER library_versions_append_only BEFORE UPDATE ON library_versions
WHEN OLD.erased_at IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.item_id IS NOT OLD.item_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.change IS NOT OLD.change OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.recorded_at IS NOT OLD.recorded_at
  OR (NEW.erased_at IS NULL AND (
        ((NEW.content IS NOT OLD.content) AND NOT (OLD.content IS NOT NULL AND NEW.content IS NULL AND NEW.content_ct IS NOT NULL AND NEW.content_ct IS OLD.content_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR ((NEW.source_name IS NOT OLD.source_name) AND NOT (OLD.source_name IS NOT NULL AND NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL AND NEW.source_name_ct IS OLD.source_name_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR (OLD.content IS NULL AND OLD.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct)
     OR (OLD.source_name IS NULL AND OLD.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct)))
  OR (NEW.erased_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM library_items WHERE id = NEW.item_id AND status = 'deleted'))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Encryption: the dual-write rules, generated from conversations (title) and memory_versions (content, source) and reviewed.
CREATE TRIGGER library_items_dual_write_insert BEFORE INSERT ON library_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.title_ct IS NOT NULL
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '') <> (NEW.title_ct IS NULL))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER library_items_dual_write_update BEFORE UPDATE ON library_items
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.title_ct IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)
       ELSE (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (COALESCE(NEW.title, '') = '' AND NEW.title_ct IS NOT NULL AND (NEW.title_ct IS NOT OLD.title_ct OR (NEW.title IS NOT OLD.title COLLATE BINARY))))
         OR (NOT (NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT (COALESCE(NEW.title, '') = '') AND (NEW.title IS NOT OLD.title COLLATE BINARY) AND (NEW.title_ct IS NULL OR NEW.title_ct IS OLD.title_ct)))
         OR ((NEW.title IS NULL AND NEW.title_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.title IS NOT NULL AND NEW.title_ct IS NOT OLD.title_ct)))
         OR (OLD.title IS NULL AND OLD.title_ct IS NOT NULL AND NEW.title_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.title IS NOT NULL AND NEW.title <> '' AND NEW.title IS NOT OLD.title COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER library_versions_dual_write_insert BEFORE INSERT ON library_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.content_ct IS NOT NULL OR NEW.source_name_ct IS NOT NULL
       ELSE (NOT (NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND (COALESCE(NEW.content, '') = '') <> (NEW.content_ct IS NULL))
         OR ((NEW.content IS NULL AND NEW.content_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.content IS NOT NULL AND NEW.content <> '')
         OR (NOT (NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND (COALESCE(NEW.source_name, '') = '') <> (NEW.source_name_ct IS NULL))
         OR ((NEW.source_name IS NULL AND NEW.source_name_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.source_name IS NOT NULL AND NEW.source_name <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER library_versions_dual_write_update BEFORE UPDATE ON library_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.content_ct IS NOT NULL AND NEW.content_ct IS NOT OLD.content_ct) OR (NEW.source_name_ct IS NOT NULL AND NEW.source_name_ct IS NOT OLD.source_name_ct)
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
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
