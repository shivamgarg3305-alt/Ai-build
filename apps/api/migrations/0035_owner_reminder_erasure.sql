-- evie:rebuild
-- evie:tables owner_reminders,owner_reminder_versions,reminder_deliveries
-- evie:replace owner_reminders_history,owner_reminder_versions_append_only,owner_reminder_versions_dual_write_update,reminder_deliveries_final
-- evie:add-columns owner_reminders.erased_at,owner_reminder_versions.erased_at
--
-- R6 (docs/NOTIFICATIONS.md, "Owner reminders"): permanent erasure of a reminder, and reminders in the archive.
-- A TABLE-REBUILD migration: it runs only through the guarded path in src/db/migrate-node.ts (on an existing database,
-- the maintenance command `npm run security:schema-migrate`: server stopped, password, verified backup first). Every row
-- and rowid is copied; before COMMIT every schema object, column, row count and per-column hash is compared with the
-- directives above, then foreign_key_check and integrity_check; any difference rolls everything back.
--
-- SQLite cannot change a CHECK constraint in place, and migration 0034's constraints did not allow a reminder's text
-- to be erased. What changes, and nothing else:
--   owner_reminders           status may be 'deleted' (a tombstone), with erased_at (new column, empty for every
--                             existing row). The only change to a deleted reminder was its erasure; it never changes
--                             again. Erasure keeps the id, the version and the schedule fields (readable by design,
--                             like a life record's dates); it never changes them.
--   owner_reminder_versions   erased_at (new column): on erasure every version's text and encrypted copy are cleared
--                             (both NULL), only while its reminder is deleted. Nothing else of a version ever changes.
--   reminder_deliveries       outcome 'previous_host': the current occurrence was already sent on the host an archive
--                             came from (written by an archive import, so a restored reminder is not sent twice). Final.
-- Every other trigger and index is recreated exactly as migration 0034 wrote it.

-- evie:step owner_reminders
ALTER TABLE owner_reminders RENAME TO owner_reminders__r6c_old;
CREATE TABLE owner_reminders (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  version     INTEGER NOT NULL CHECK (version >= 1),
  status      TEXT NOT NULL CHECK (status IN ('scheduled', 'completed', 'cancelled', 'deleted')),
  due_date    TEXT NOT NULL CHECK (due_date GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  due_time    TEXT NOT NULL CHECK (due_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  time_zone   TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  erased_at   TEXT,
  CHECK ((status = 'deleted') = (erased_at IS NOT NULL))
);
INSERT INTO owner_reminders (rowid, id, user_id, version, status, due_date, due_time, time_zone, last_claim, created_at, updated_at) SELECT rowid, id, user_id, version, status, due_date, due_time, time_zone, last_claim, created_at, updated_at FROM owner_reminders__r6c_old;
DROP TABLE owner_reminders__r6c_old;
CREATE INDEX idx_owner_reminders_due ON owner_reminders(user_id, status, due_date);
CREATE TRIGGER owner_reminders_owner_only BEFORE INSERT ON owner_reminders
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.version IS NOT 1 OR NEW.status IS NOT 'scheduled'
BEGIN SELECT RAISE(ABORT, 'invalid_reminder'); END;
CREATE TRIGGER owner_reminders_no_delete BEFORE DELETE ON owner_reminders
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- A change needs its version recorded first (same state), moves one version at a time, and only from scheduled.
-- Erasure (R6): from any live state to 'deleted', with erased_at, the version and the schedule unchanged; final.
CREATE TRIGGER owner_reminders_history BEFORE UPDATE ON owner_reminders
WHEN OLD.status IS 'deleted' OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.status IS 'deleted' AND (NEW.erased_at IS NULL OR NEW.version IS NOT OLD.version OR NEW.due_date IS NOT OLD.due_date
      OR NEW.due_time IS NOT OLD.due_time OR NEW.time_zone IS NOT OLD.time_zone))
  OR (NEW.status IS NOT 'deleted' AND (OLD.status IS NOT 'scheduled' OR NEW.erased_at IS NOT NULL OR NEW.version IS NOT OLD.version + 1
      OR NOT EXISTS (SELECT 1 FROM owner_reminder_versions v WHERE v.reminder_id = NEW.id AND v.version = NEW.version AND v.status = NEW.status
                       AND v.due_date = NEW.due_date AND v.due_time = NEW.due_time AND v.time_zone = NEW.time_zone)))
BEGIN SELECT RAISE(ABORT, 'reminder_history_required'); END;

-- evie:step owner_reminder_versions
ALTER TABLE owner_reminder_versions RENAME TO owner_reminder_versions__r6c_old;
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
  erased_at    TEXT,
  UNIQUE (reminder_id, version),
  -- The text is present (as plaintext, or once purged as its encrypted copy) until the reminder is erased; then neither.
  CHECK (text IS NOT NULL OR text_ct IS NOT NULL OR erased_at IS NOT NULL),
  CHECK (erased_at IS NULL OR (text IS NULL AND text_ct IS NULL)),
  CHECK ((change = 'created') = (version = 1)),
  CHECK ((change IN ('created', 'edited') AND status = 'scheduled') OR (change = status))
);
INSERT INTO owner_reminder_versions (rowid, id, reminder_id, user_id, version, change, status, text, text_ct, due_date, due_time, time_zone, created_at) SELECT rowid, id, reminder_id, user_id, version, change, status, text, text_ct, due_date, due_time, time_zone, created_at FROM owner_reminder_versions__r6c_old;
DROP TABLE owner_reminder_versions__r6c_old;
CREATE INDEX idx_owner_reminder_versions_user ON owner_reminder_versions(user_id, reminder_id, version);
CREATE TRIGGER owner_reminder_versions_sequence BEFORE INSERT ON owner_reminder_versions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_reminders WHERE id = NEW.reminder_id)
  OR NEW.version IS NOT (SELECT version FROM owner_reminders WHERE id = NEW.reminder_id) + (NEW.change IS NOT 'created')
  OR (NEW.change IS NOT 'created' AND (SELECT status FROM owner_reminders WHERE id = NEW.reminder_id) IS NOT 'scheduled')
BEGIN SELECT RAISE(ABORT, 'invalid_reminder_version'); END;
CREATE TRIGGER owner_reminder_versions_no_delete BEFORE DELETE ON owner_reminder_versions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- Only the encryption backfill (adding the copy), the post-commitment purge (dropping the plaintext, the copy kept) and
-- erasure (R6: text and copy cleared, only while the reminder is deleted; then final) may change a stored version.
CREATE TRIGGER owner_reminder_versions_append_only BEFORE UPDATE ON owner_reminder_versions
WHEN OLD.erased_at IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.reminder_id IS NOT OLD.reminder_id OR NEW.user_id IS NOT OLD.user_id OR NEW.version IS NOT OLD.version
  OR NEW.change IS NOT OLD.change OR NEW.status IS NOT OLD.status OR NEW.due_date IS NOT OLD.due_date OR NEW.due_time IS NOT OLD.due_time
  OR NEW.time_zone IS NOT OLD.time_zone OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.erased_at IS NOT NULL AND (NEW.text IS NOT NULL OR NEW.text_ct IS NOT NULL
      OR (SELECT status FROM owner_reminders WHERE id = NEW.reminder_id) IS NOT 'deleted'))
  OR (NEW.erased_at IS NULL AND (
        ((NEW.text IS NOT OLD.text) AND NOT (OLD.text IS NOT NULL AND NEW.text IS NULL AND NEW.text_ct IS NOT NULL AND NEW.text_ct IS OLD.text_ct AND EXISTS (SELECT 1 FROM encryption_commitment)))
     OR (OLD.text IS NULL AND OLD.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)))
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER owner_reminder_versions_dual_write_insert BEFORE INSERT ON owner_reminder_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN NEW.text_ct IS NOT NULL
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '') <> (NEW.text_ct IS NULL))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM encryption_commitment))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '')
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;
-- (As 0034, with goal_reviews' erasure clauses: an erased version may drop its copy.)
CREATE TRIGGER owner_reminder_versions_dual_write_update BEFORE UPDATE ON owner_reminder_versions
WHEN CASE (SELECT state FROM encryption_state WHERE id = 1)
       WHEN 'plaintext' THEN (NEW.text_ct IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)
       ELSE (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (COALESCE(NEW.text, '') = '' AND NEW.text_ct IS NOT NULL AND (NEW.text_ct IS NOT OLD.text_ct OR (NEW.text IS NOT OLD.text COLLATE BINARY))))
         OR (NOT (NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT (COALESCE(NEW.text, '') = '') AND (NEW.text IS NOT OLD.text COLLATE BINARY) AND (NEW.text_ct IS NULL OR NEW.text_ct IS OLD.text_ct)))
         OR ((NEW.text IS NULL AND NEW.text_ct IS NOT NULL) AND (NOT EXISTS (SELECT 1 FROM encryption_commitment) OR (OLD.text IS NOT NULL AND NEW.text_ct IS NOT OLD.text_ct)))
         OR (OLD.text IS NULL AND OLD.text_ct IS NOT NULL AND NEW.text_ct IS NULL AND NOT (NEW.erased_at IS NOT NULL))
         OR (EXISTS (SELECT 1 FROM encryption_commitment) AND NEW.text IS NOT NULL AND NEW.text <> '' AND NEW.text IS NOT OLD.text COLLATE BINARY AND NOT (NEW.erased_at IS NOT NULL))
     END
BEGIN SELECT RAISE(ABORT, 'dual_write_required'); END;

-- evie:step reminder_deliveries
ALTER TABLE reminder_deliveries RENAME TO reminder_deliveries__r6c_old;
CREATE TABLE reminder_deliveries (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  reminder_id     TEXT NOT NULL REFERENCES owner_reminders(id),
  occurrence_key  TEXT NOT NULL CHECK (length(occurrence_key) BETWEEN 1 AND 200),
  scheduled_for   TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('claimed', 'notified', 'failed', 'stale', 'previous_host')),
  notification_id TEXT,
  late            INTEGER NOT NULL CHECK (late IN (0, 1)),
  attempts        INTEGER NOT NULL CHECK (attempts >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (user_id, occurrence_key),
  CHECK ((outcome = 'notified') = (notification_id IS NOT NULL))
);
INSERT INTO reminder_deliveries (rowid, id, user_id, reminder_id, occurrence_key, scheduled_for, outcome, notification_id, late, attempts, created_at, updated_at) SELECT rowid, id, user_id, reminder_id, occurrence_key, scheduled_for, outcome, notification_id, late, attempts, created_at, updated_at FROM reminder_deliveries__r6c_old;
DROP TABLE reminder_deliveries__r6c_old;
CREATE INDEX idx_reminder_deliveries_reminder ON reminder_deliveries(user_id, reminder_id);
CREATE TRIGGER reminder_deliveries_owner_only BEFORE INSERT ON reminder_deliveries
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NEW.user_id IS NOT (SELECT user_id FROM owner_reminders WHERE id = NEW.reminder_id)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER reminder_deliveries_no_delete BEFORE DELETE ON reminder_deliveries
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- Notified, stale (missed) and previous_host (sent before an archive import) are final.
CREATE TRIGGER reminder_deliveries_final BEFORE UPDATE ON reminder_deliveries
WHEN OLD.outcome IN ('notified', 'stale', 'previous_host') OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.reminder_id IS NOT OLD.reminder_id
  OR NEW.occurrence_key IS NOT OLD.occurrence_key OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'proactive_event_final'); END;
