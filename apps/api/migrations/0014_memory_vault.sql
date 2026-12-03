-- F5: the lifetime memory vault. Extends the 0001 `memories` table (never used by code until now) instead of
-- replacing it.
--
-- memories          one row per memory: its stable id, owner, category (the existing `kind` column), current status,
--                   current version and current content (for search), retrieval exclusion, and a normalised key
--                   (subject / attribute) used to detect duplicates and contradictions.
-- memory_versions   APPEND-ONLY history: every version of every memory, with its evidence classification (the F3
--                   evidence kinds and confidence caps), provenance (source type, reference, conversation and message),
--                   event time and record time, what changed and why. A correction is a new version; the previous one
--                   stays.
--
-- Deletion is ERASURE with a tombstone: the content of the memory and of every version is replaced by '' and
-- `erased_at` is set; ids, timestamps, category and the fact that it existed remain (the audit chain records the
-- deletion, without content). The database refuses any other change to a version. Physical erasure from database pages,
-- the WAL, or copies and backups made earlier is NOT guaranteed (docs/MEMORY.md).
--
-- Upgrade-safe: no table is rebuilt and no row is deleted. Existing memories rows (none were written by any code) get
-- version 1 with an 'assumption' classification, because their provenance is unknown.

ALTER TABLE memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE memories ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE memories ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN subject TEXT;
ALTER TABLE memories ADD COLUMN attribute TEXT;
ALTER TABLE memories ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
ALTER TABLE memories ADD COLUMN last_claim TEXT;
ALTER TABLE memories ADD COLUMN erased_at TEXT;

UPDATE memories SET search_text = lower(content);
CREATE INDEX idx_memories_owner_status ON memories(user_id, status, updated_at);
CREATE INDEX idx_memories_key ON memories(user_id, subject, attribute);

CREATE TABLE memory_versions (
  id                      TEXT PRIMARY KEY,
  memory_id               TEXT NOT NULL REFERENCES memories(id),
  user_id                 TEXT NOT NULL REFERENCES users(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  content                 TEXT NOT NULL,
  -- The F3 evidence classification (apps/api/src/assistant/evidence.ts): validated in code by claimSchema.
  evidence_kind           TEXT NOT NULL CHECK (evidence_kind IN ('owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption')),
  confidence              TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high', 'verified')),
  source_type             TEXT CHECK (source_type IS NULL OR source_type IN ('owner', 'document', 'conversation')),
  source_ref              TEXT,
  source_conversation_id  TEXT,
  source_message_id       TEXT,
  basis                   TEXT NOT NULL DEFAULT '[]',
  event_time              TEXT,
  event_precision         TEXT CHECK (event_precision IS NULL OR event_precision IN ('instant', 'day', 'month', 'year', 'approximate')),
  recorded_at             TEXT NOT NULL,
  change                  TEXT NOT NULL CHECK (change IN ('created', 'captured', 'corrected', 'legacy')),
  reason                  TEXT,
  created_at              TEXT NOT NULL,
  erased_at               TEXT,
  UNIQUE (memory_id, version)
);
CREATE INDEX idx_memory_versions_owner ON memory_versions(user_id, memory_id, version);

INSERT INTO memory_versions (id, memory_id, user_id, version, content, evidence_kind, confidence, source_type, source_ref, source_message_id, recorded_at, change, created_at)
SELECT lower(hex(randomblob(16))), id, user_id, 1, content, 'assumption', 'low', NULL, NULL, source_message_id, created_at, 'legacy', created_at
FROM memories;

-- Memories: only the bound owner; known categories and statuses; legal transitions only ------------------------------
CREATE TRIGGER memories_owner_only BEFORE INSERT ON memories
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

CREATE TRIGGER memories_valid_insert BEFORE INSERT ON memories
WHEN NEW.kind NOT IN ('fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson')
  OR NEW.status NOT IN ('candidate', 'active')
  OR NEW.version IS NOT 1 OR NEW.excluded NOT IN (0, 1) OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_memory'); END;

CREATE TRIGGER memories_valid_update BEFORE UPDATE ON memories
WHEN OLD.status IN ('rejected', 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.kind NOT IN ('fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson')
  OR NEW.excluded NOT IN (0, 1)
  OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
  OR (NEW.status IS NOT OLD.status AND NOT (
       (OLD.status = 'candidate' AND NEW.status IN ('active', 'rejected', 'deleted'))
    OR (OLD.status IN ('active', 'outdated', 'disputed') AND NEW.status IN ('active', 'outdated', 'disputed', 'deleted'))
  ))
  OR (NEW.status IN ('rejected', 'deleted') AND (NEW.content IS NOT '' OR NEW.search_text IS NOT '' OR NEW.erased_at IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_memory_change'); END;

-- Tombstones are kept: a memory row is never removed.
CREATE TRIGGER memories_no_delete BEFORE DELETE ON memories
BEGIN SELECT RAISE(ABORT, 'memory_tombstone_required'); END;

-- Versions: same owner as their memory; numbered contiguously; append-only except erasure ----------------------------
CREATE TRIGGER memory_versions_insert BEFORE INSERT ON memory_versions
WHEN NOT EXISTS (SELECT 1 FROM memories WHERE id = NEW.memory_id AND user_id = NEW.user_id)
  OR NEW.version IS NOT (SELECT COALESCE(MAX(version), 0) + 1 FROM memory_versions WHERE memory_id = NEW.memory_id)
  OR NEW.erased_at IS NOT NULL
  OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.source_message_id AND user_id = NEW.user_id))
  OR (NEW.source_conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.source_conversation_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'invalid_memory_version'); END;

-- The only permitted change: erasure (content emptied, erased_at set once). Nothing else about a version ever changes.
-- (source_message_id and source_conversation_id may be cleared when the source conversation is deleted.)
CREATE TRIGGER memory_versions_append_only BEFORE UPDATE ON memory_versions
WHEN OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.memory_id IS NOT OLD.memory_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence
  OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.event_time IS NOT OLD.event_time OR NEW.event_precision IS NOT OLD.event_precision
  OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.change IS NOT OLD.change OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.source_message_id IS NOT OLD.source_message_id AND NEW.source_message_id IS NOT NULL)
  OR (NEW.source_conversation_id IS NOT OLD.source_conversation_id AND NEW.source_conversation_id IS NOT NULL)
  OR (NEW.erased_at IS NOT NULL AND (NEW.content IS NOT '' OR NEW.source_ref IS NOT NULL OR NEW.reason IS NOT NULL))
  OR (NEW.erased_at IS NULL AND (NEW.content IS NOT OLD.content OR NEW.source_ref IS NOT OLD.source_ref OR NEW.reason IS NOT OLD.reason))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TRIGGER memory_versions_no_delete BEFORE DELETE ON memory_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- When a source conversation is deleted, its memories keep their content but lose the dangling link.
CREATE TRIGGER memory_versions_source_conversation_deleted AFTER DELETE ON conversations
BEGIN
  UPDATE memory_versions SET source_conversation_id = NULL, source_message_id = NULL WHERE source_conversation_id = OLD.id AND erased_at IS NULL;
END;
