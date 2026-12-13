-- R6 (docs/NOTIFICATIONS.md, "Owner reminders"): reminders the owner writes, at a date and time they choose.
--
--   owner_reminders          the CURRENT schedule and state of each reminder (date, time, time zone, status, version).
--                            No personal text here: the text lives in the versions, encrypted like every other personal
--                            field. Changes only while scheduled, one version at a time, and only with the matching
--                            version row already recorded. Completed and cancelled are final. Never deleted.
--   owner_reminder_versions  the HISTORY: one row per change (created, edited, completed, cancelled) holding the full
--                            state at that moment, the text included. Append-only (only the encryption backfill and the
--                            post-commitment purge may touch a stored row).
--   reminder_deliveries      the exactly-once ledger for reminder notifications, like proactive_events (0033): an
--                            occurrence (reminder id, date, time, time zone) is claimed before it is notified, so overlapping
--                            runs, restarts and later runs never send it twice; a failed or crashed claim is retried; a
--                            reminder whose time passed long before EVIE next checked is recorded as missed (stale), never
--                            sent. Keys hold ids, dates and times only, never the text.
CREATE TABLE owner_reminders (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  version     INTEGER NOT NULL CHECK (version >= 1),
  status      TEXT NOT NULL CHECK (status IN ('scheduled', 'completed', 'cancelled')),
  due_date    TEXT NOT NULL CHECK (due_date GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  due_time    TEXT NOT NULL CHECK (due_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  time_zone   TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_owner_reminders_due ON owner_reminders(user_id, status, due_date);

CREATE TABLE owner_reminder_versions (
  id           TEXT PRIMARY KEY,
  reminder_id  TEXT NOT NULL REFERENCES owner_reminders(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  version      INTEGER NOT NULL CHECK (version >= 1),
  change       TEXT NOT NULL CHECK (change IN ('created', 'edited', 'completed', 'cancelled')),
  status       TEXT NOT NULL CHECK (status IN ('scheduled', 'completed', 'cancelled')),
  text         TEXT CHECK (text IS NULL OR length(text) BETWEEN 1 AND 500),
  text_ct      TEXT CHECK (text_ct IS NULL OR text_ct LIKE 'enc:v1:%'),
  due_date     TEXT NOT NULL CHECK (due_date GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  due_time     TEXT NOT NULL CHECK (due_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  time_zone    TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  created_at   TEXT NOT NULL,
  UNIQUE (reminder_id, version),
  CHECK (text IS NOT NULL OR text_ct IS NOT NULL),
  CHECK ((change = 'created') = (version = 1)),
  CHECK ((change IN ('created', 'edited') AND status = 'scheduled') OR (change = status))
);
CREATE INDEX idx_owner_reminder_versions_user ON owner_reminder_versions(user_id, reminder_id, version);

CREATE TABLE reminder_deliveries (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  reminder_id     TEXT NOT NULL REFERENCES owner_reminders(id),
  occurrence_key  TEXT NOT NULL CHECK (length(occurrence_key) BETWEEN 1 AND 200),
  scheduled_for   TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('claimed', 'notified', 'failed', 'stale')),
  notification_id TEXT,
  late            INTEGER NOT NULL CHECK (late IN (0, 1)),
  attempts        INTEGER NOT NULL CHECK (attempts >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (user_id, occurrence_key),
  CHECK ((outcome = 'notified') = (notification_id IS NOT NULL))
);
CREATE INDEX idx_reminder_deliveries_reminder ON reminder_deliveries(user_id, reminder_id);

-- ---- owner only, never deleted ----------------------------------------------------------------------------------------
CREATE TRIGGER owner_reminders_owner_only BEFORE INSERT ON owner_reminders
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.version IS NOT 1 OR NEW.status IS NOT 'scheduled'
BEGIN SELECT RAISE(ABORT, 'invalid_reminder'); END;
CREATE TRIGGER owner_reminders_no_delete BEFORE DELETE ON owner_reminders
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- A change needs its version recorded first (same state), moves one version at a time, and only from scheduled.
CREATE TRIGGER owner_reminders_history BEFORE UPDATE ON owner_reminders
WHEN OLD.status IS NOT 'scheduled' OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.version IS NOT OLD.version + 1
  OR NOT EXISTS (SELECT 1 FROM owner_reminder_versions v WHERE v.reminder_id = NEW.id AND v.version = NEW.version AND v.status = NEW.status
                   AND v.due_date = NEW.due_date AND v.due_time = NEW.due_time AND v.time_zone = NEW.time_zone)
BEGIN SELECT RAISE(ABORT, 'reminder_history_required'); END;

CREATE TRIGGER owner_reminder_versions_sequence BEFORE INSERT ON owner_reminder_versions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_reminders WHERE id = NEW.reminder_id)
  OR NEW.version IS NOT (SELECT version FROM owner_reminders WHERE id = NEW.reminder_id) + (NEW.change IS NOT 'created')
  OR (NEW.change IS NOT 'created' AND (SELECT status FROM owner_reminders WHERE id = NEW.reminder_id) IS NOT 'scheduled')
BEGIN SELECT RAISE(ABORT, 'invalid_reminder_version'); END;
CREATE TRIGGER owner_reminder_versions_no_delete BEFORE DELETE ON owner_reminder_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- Only the encryption backfill (adding the copy) and the post-commitment purge (dropping the plaintext, the copy kept)
-- may change a stored version.
CREATE TRIGGER owner_reminder_versions_append_only BEFORE UPDATE ON owner_reminder_versions
WHEN NEW.id IS NOT OLD.id OR NEW.reminder_id IS NOT OLD.reminder_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.change IS NOT OLD.change OR NEW.status IS NOT OLD.status OR NEW.due_date IS NOT OLD.due_date OR NEW.due_time IS NOT OLD.due_time
  OR NEW.time_zone IS NOT OLD.time_zone OR NEW.created_at IS NOT OLD.created_at
  OR ((NEW.text IS NOT OLD.text) AND NOT (OLD.text IS NOT NULL AND NEW.text IS NULL AND NEW.text_ct IS NOT NULL AND NEW.text_ct IS OLD.text_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
  OR (OLD.text IS NULL AND OLD.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Encryption: the dual-write rules, generated from goal_reviews (observations) without its erasure clauses, and reviewed.
CREATE TRIGGER owner_reminder_versions_dual_write_insert BEFORE INSERT ON owner_reminder_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.text_ct IS NOT NULL
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '') <> (NEW.text_ct IS NULL))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
CREATE TRIGGER owner_reminder_versions_dual_write_update BEFORE UPDATE ON owner_reminder_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '' AND NEW.text_ct IS NOT NULL AND (NEW.text_ct IS NOT OLD.text_ct OR (NEW.text IS NOT OLD.text COLLATE BINARY))))
         OR (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT (COALESCE(NEW.text, '') = '') AND (NEW.text IS NOT OLD.text COLLATE BINARY) AND (NEW.text_ct IS NULL OR NEW.text_ct IS OLD.text_ct)))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.text IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)))
         OR (OLD.text IS NULL AND OLD.text_ct IS NOT NULL AND NEW.text_ct IS NULL)
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '' AND NEW.text IS NOT OLD.text COLLATE BINARY)
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- ---- the delivery ledger (as proactive_events) ------------------------------------------------------------------------
CREATE TRIGGER reminder_deliveries_owner_only BEFORE INSERT ON reminder_deliveries
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NEW.user_id IS NOT (SELECT user_id FROM owner_reminders WHERE id = NEW.reminder_id)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER reminder_deliveries_no_delete BEFORE DELETE ON reminder_deliveries
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER reminder_deliveries_final BEFORE UPDATE ON reminder_deliveries
WHEN OLD.outcome IN ('notified', 'stale') OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.reminder_id IS NOT OLD.reminder_id
  OR NEW.occurrence_key IS NOT OLD.occurrence_key OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'proactive_event_final'); END;
