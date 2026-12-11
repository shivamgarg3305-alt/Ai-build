-- Principle 16 (docs/GOALS.md): recorded goal reviews (daily, monthly, lifelong).
--
-- A review is the owner's own record of looking back at a period: their observations (personal content, encrypted like
-- every other personal field) and a snapshot of which goals were in which group at that moment (goal ids only; titles
-- are read live). Reviews are APPEND-ONLY: a new review never replaces an earlier one, and nothing but erasure (a
-- journaled deletion, which clears the observations) changes a stored review.
CREATE TABLE goal_reviews (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  kind             TEXT NOT NULL CHECK (kind IN ('daily', 'monthly', 'lifelong')),
  period           TEXT NOT NULL CHECK (
                     (kind = 'daily' AND period GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]')
                     OR (kind = 'monthly' AND period GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]')
                     OR (kind = 'lifelong' AND period = 'lifelong')),
  time_zone        TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  observations     TEXT,
  observations_ct  TEXT CHECK (observations_ct IS NULL OR observations_ct LIKE 'enc:v1:%'),
  snapshot         TEXT NOT NULL CHECK (json_valid(snapshot)),
  status           TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  last_claim       TEXT,
  created_at       TEXT NOT NULL,
  erased_at        TEXT,
  CHECK ((status = 'deleted') = (erased_at IS NOT NULL)),
  CHECK (erased_at IS NULL OR (observations IS NULL AND observations_ct IS NULL))
);
CREATE INDEX idx_goal_reviews_user ON goal_reviews(user_id, kind, period, created_at);

CREATE TRIGGER goal_reviews_owner_only BEFORE INSERT ON goal_reviews
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'invalid_goal_review'); END;
CREATE TRIGGER goal_reviews_new BEFORE INSERT ON goal_reviews
WHEN NEW.status IS NOT 'active' OR NEW.erased_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_goal_review'); END;
CREATE TRIGGER goal_reviews_no_delete BEFORE DELETE ON goal_reviews
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- Only erasure, the encryption backfill (adding the copy) and the post-commitment purge (dropping the plaintext, the
-- copy kept) may change a stored review.
CREATE TRIGGER goal_reviews_append_only BEFORE UPDATE ON goal_reviews
WHEN OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.kind IS NOT OLD.kind OR NEW.period IS NOT OLD.period
  OR NEW.time_zone IS NOT OLD.time_zone OR NEW.snapshot IS NOT OLD.snapshot OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.status = 'active' AND (
        ((NEW.observations IS NOT OLD.observations) AND NOT (OLD.observations IS NOT NULL AND NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL AND NEW.observations_ct IS OLD.observations_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR (OLD.observations IS NULL AND OLD.observations_ct IS NOT NULL AND NEW.observations_ct IS NOT OLD.observations_ct)))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Encryption: the dual-write rules, generated from library_items (title) and reviewed.
CREATE TRIGGER goal_reviews_dual_write_insert BEFORE INSERT ON goal_reviews
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.observations_ct IS NOT NULL
       ELSE (NOT (NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL) AND (COALESCE(NEW.observations, '') = '') <> (NEW.observations_ct IS NULL))
         OR ((NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.observations IS NOT NULL AND NEW.observations <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER goal_reviews_dual_write_update BEFORE UPDATE ON goal_reviews
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.observations_ct IS NOT NULL AND NEW.observations_ct IS NOT OLD.observations_ct)
       ELSE (NOT (NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL) AND (COALESCE(NEW.observations, '') = '' AND NEW.observations_ct IS NOT NULL AND (NEW.observations_ct IS NOT OLD.observations_ct OR (NEW.observations IS NOT OLD.observations COLLATE BINARY))))
         OR (NOT (NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL) AND (NOT (COALESCE(NEW.observations, '') = '') AND (NEW.observations IS NOT OLD.observations COLLATE BINARY) AND (NEW.observations_ct IS NULL OR NEW.observations_ct IS OLD.observations_ct)))
         OR ((NEW.observations IS NULL AND NEW.observations_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.observations IS NOT NULL AND NEW.observations_ct IS NOT OLD.observations_ct)))
         OR (OLD.observations IS NULL AND OLD.observations_ct IS NOT NULL AND NEW.observations_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.observations IS NOT NULL AND NEW.observations <> '' AND NEW.observations IS NOT OLD.observations COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
