-- F6: life understanding: a chronological, source-grounded personal knowledge graph built on the F5 memory vault.
--
-- life_entities          one row per person, place, event, experience, project, goal, milestone, decision, preference
--                        or belief: stable id, owner, type, current title, current version, status, retrieval exclusion.
-- life_entity_versions   APPEND-ONLY history. Every change (correction, goal progress or state, decision outcome or
--                        reversal, a preference or belief that changed) is a new version with its own F3 evidence
--                        classification and provenance, its own EFFECTIVE time (when it happened / became true, with
--                        precision, or NULL = unknown) and its record time. Nothing is silently replaced.
-- life_links             relationships between entities and/or F5 memories (participated_in, happened_at, influenced,
--                        relates_to, changed, documents, part_of, before), each with evidence and provenance. A link is
--                        never edited: a correction is a new link that supersedes the old one, which stays as history.
--
-- Deletion is erasure with a tombstone (as in F5): texts replaced by '', the row kept, never removed.

CREATE TABLE life_entities (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  type        TEXT NOT NULL CHECK (type IN ('person', 'place', 'event', 'experience', 'project', 'goal', 'milestone', 'decision', 'preference', 'belief')),
  title       TEXT NOT NULL,
  search_text TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('active', 'outdated', 'disputed', 'deleted')),
  version     INTEGER NOT NULL CHECK (version >= 1),
  excluded    INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  erased_at   TEXT
);
CREATE INDEX idx_life_entities_owner ON life_entities(user_id, type, status);

CREATE TABLE life_entity_versions (
  id                      TEXT PRIMARY KEY,
  entity_id               TEXT NOT NULL REFERENCES life_entities(id),
  user_id                 TEXT NOT NULL REFERENCES users(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  title                   TEXT NOT NULL,
  -- Type-specific structured details (goal horizon/state/target, decision options/reasoning/outcome, ...), JSON.
  details                 TEXT NOT NULL DEFAULT '{}',
  -- Owner text for this change: progress note, outcome, reason for a correction or a change of mind.
  note                    TEXT,
  evidence_kind           TEXT NOT NULL CHECK (evidence_kind IN ('owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption')),
  confidence              TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high', 'verified')),
  source_type             TEXT CHECK (source_type IS NULL OR source_type IN ('owner', 'document', 'conversation')),
  source_ref              TEXT,
  basis                   TEXT NOT NULL DEFAULT '[]',
  -- When it happened or became true; NULL = unknown. Never filled in by the system.
  effective_time          TEXT,
  effective_precision     TEXT CHECK (effective_precision IS NULL OR effective_precision IN ('instant', 'day', 'month', 'year', 'approximate')),
  end_time                TEXT,
  recorded_at             TEXT NOT NULL,
  change                  TEXT NOT NULL CHECK (change IN ('created', 'corrected', 'progress', 'state', 'outcome', 'evolved')),
  created_at              TEXT NOT NULL,
  erased_at               TEXT,
  UNIQUE (entity_id, version),
  CHECK ((effective_time IS NULL) = (effective_precision IS NULL))
);
CREATE INDEX idx_life_versions_owner ON life_entity_versions(user_id, entity_id, version);

CREATE TABLE life_links (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  from_kind       TEXT NOT NULL CHECK (from_kind IN ('entity', 'memory')),
  from_id         TEXT NOT NULL,
  to_kind         TEXT NOT NULL CHECK (to_kind IN ('entity', 'memory')),
  to_id           TEXT NOT NULL,
  relation        TEXT NOT NULL CHECK (relation IN ('participated_in', 'happened_at', 'influenced', 'relates_to', 'changed', 'documents', 'part_of', 'before')),
  status          TEXT NOT NULL CHECK (status IN ('active', 'outdated', 'disputed', 'superseded', 'deleted')),
  evidence_kind   TEXT NOT NULL CHECK (evidence_kind IN ('owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption')),
  confidence      TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high', 'verified')),
  source_type     TEXT CHECK (source_type IS NULL OR source_type IN ('owner', 'document', 'conversation')),
  source_ref      TEXT,
  note            TEXT,
  -- For an interpretation: the memories or life records it was inferred from (ids only).
  basis           TEXT NOT NULL DEFAULT '[]',
  supersedes      TEXT REFERENCES life_links(id),
  last_claim      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  CHECK (NOT (from_kind = to_kind AND from_id = to_id))
);
CREATE INDEX idx_life_links_from ON life_links(user_id, from_id);
CREATE INDEX idx_life_links_to ON life_links(user_id, to_id);

-- Single owner ---------------------------------------------------------------------------------------------------
CREATE TRIGGER life_entities_owner_only BEFORE INSERT ON life_entities
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active' OR NEW.version IS NOT 1 OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_life_record'); END;

CREATE TRIGGER life_entities_change BEFORE UPDATE ON life_entities
WHEN OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.type IS NOT OLD.type OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1)
  OR (NEW.status = 'deleted' AND (NEW.title IS NOT '' OR NEW.search_text IS NOT '' OR NEW.erased_at IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_life_change'); END;

CREATE TRIGGER life_entities_no_delete BEFORE DELETE ON life_entities
BEGIN SELECT RAISE(ABORT, 'life_tombstone_required'); END;

-- Versions: same owner, contiguous, append-only except erasure ---------------------------------------------------
CREATE TRIGGER life_versions_insert BEFORE INSERT ON life_entity_versions
WHEN NOT EXISTS (SELECT 1 FROM life_entities WHERE id = NEW.entity_id AND user_id = NEW.user_id AND status <> 'deleted')
  OR NEW.version IS NOT (SELECT COALESCE(MAX(version), 0) + 1 FROM life_entity_versions WHERE entity_id = NEW.entity_id)
  OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_life_version'); END;

CREATE TRIGGER life_versions_append_only BEFORE UPDATE ON life_entity_versions
WHEN OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.entity_id IS NOT OLD.entity_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.effective_time IS NOT OLD.effective_time OR NEW.effective_precision IS NOT OLD.effective_precision OR NEW.end_time IS NOT OLD.end_time
  OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.change IS NOT OLD.change OR NEW.created_at IS NOT OLD.created_at
  OR NEW.erased_at IS NULL
  OR NEW.title IS NOT '' OR NEW.details IS NOT '{}' OR NEW.note IS NOT NULL OR NEW.source_ref IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TRIGGER life_versions_no_delete BEFORE DELETE ON life_entity_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Links: both ends belong to the owner; never edited except status (and erasure of their texts); never removed.
-- A superseded link is history: its only remaining change is erasure (when one of its ends is deleted).
CREATE TRIGGER life_links_insert BEFORE INSERT ON life_links
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NEW.status IS NOT 'active'
  OR (NEW.from_kind = 'entity' AND NOT EXISTS (SELECT 1 FROM life_entities WHERE id = NEW.from_id AND user_id = NEW.user_id AND status <> 'deleted'))
  OR (NEW.from_kind = 'memory' AND NOT EXISTS (SELECT 1 FROM memories WHERE id = NEW.from_id AND user_id = NEW.user_id AND status IN ('active', 'outdated', 'disputed')))
  OR (NEW.to_kind = 'entity' AND NOT EXISTS (SELECT 1 FROM life_entities WHERE id = NEW.to_id AND user_id = NEW.user_id AND status <> 'deleted'))
  OR (NEW.to_kind = 'memory' AND NOT EXISTS (SELECT 1 FROM memories WHERE id = NEW.to_id AND user_id = NEW.user_id AND status IN ('active', 'outdated', 'disputed')))
  OR (NEW.supersedes IS NOT NULL AND NOT EXISTS (SELECT 1 FROM life_links WHERE id = NEW.supersedes AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'invalid_life_link'); END;

CREATE TRIGGER life_links_change BEFORE UPDATE ON life_links
WHEN OLD.status = 'deleted' OR (OLD.status = 'superseded' AND NEW.status IS NOT 'deleted')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.from_kind IS NOT OLD.from_kind OR NEW.from_id IS NOT OLD.from_id
  OR NEW.to_kind IS NOT OLD.to_kind OR NEW.to_id IS NOT OLD.to_id OR NEW.relation IS NOT OLD.relation
  OR NEW.evidence_kind IS NOT OLD.evidence_kind OR NEW.confidence IS NOT OLD.confidence OR NEW.source_type IS NOT OLD.source_type OR NEW.basis IS NOT OLD.basis
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.status <> 'deleted' AND (NEW.source_ref IS NOT OLD.source_ref OR NEW.note IS NOT OLD.note))
  OR (NEW.status = 'deleted' AND (NEW.source_ref IS NOT NULL OR NEW.note IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'invalid_life_link_change'); END;

CREATE TRIGGER life_links_no_delete BEFORE DELETE ON life_links
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
