-- R6 (docs/NOTIFICATIONS.md, "Proactive"): the occurrence ledger that makes proactive notifications exactly-once.
--
-- Each proactive occurrence (a goal date, a task's day, a review reminder, an action waiting for approval) has a key
-- such as `goal.overdue:<goal id>:<target date>`. A row is claimed before the notification is raised, so the same
-- occurrence is never notified twice: not by two overlapping runs, not after a restart, not days later. A claim whose
-- run failed or crashed is retried. Keys hold ids, dates and rule names only, never record content.
CREATE TABLE proactive_events (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  occurrence_key  TEXT NOT NULL CHECK (length(occurrence_key) BETWEEN 1 AND 200),
  rule            TEXT NOT NULL CHECK (rule IN ('goal.due_soon', 'goal.overdue', 'task.due', 'review.daily', 'review.monthly', 'approval.pending')),
  scheduled_for   TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('claimed', 'notified', 'failed', 'stale')),
  notification_id TEXT,
  attempts        INTEGER NOT NULL CHECK (attempts >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (user_id, occurrence_key),
  CHECK ((outcome = 'notified') = (notification_id IS NOT NULL))
);
CREATE TRIGGER proactive_events_owner_only BEFORE INSERT ON proactive_events
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
CREATE TRIGGER proactive_events_no_delete BEFORE DELETE ON proactive_events
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
-- A notified or stale occurrence is final; only a claim or a failure may move on.
CREATE TRIGGER proactive_events_final BEFORE UPDATE ON proactive_events
WHEN OLD.outcome IN ('notified', 'stale') OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.occurrence_key IS NOT OLD.occurrence_key OR NEW.rule IS NOT OLD.rule OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'proactive_event_final'); END;

-- The last proactive run (for the status shown to the owner).
CREATE TABLE proactive_runs (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  last_run_at TEXT NOT NULL,
  trigger     TEXT NOT NULL CHECK (trigger IN ('scheduler', 'request')),
  created     INTEGER NOT NULL CHECK (created >= 0),
  error       TEXT CHECK (error IS NULL OR length(error) <= 200)
);
