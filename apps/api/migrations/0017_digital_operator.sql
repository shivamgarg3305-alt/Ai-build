-- F9: the digital operator. Extends the F2.6 action lifecycle (0011); nothing there is rebuilt or relaxed.
--
-- action_requests       + purpose: the owner's own request that led EVIE to prepare the action (shown as "why"; never
--                         in the audit log). + client_request_id: idempotency for preparing (as in F4). Both are set
--                         once, when the action is proposed, and never change.
-- action_executions     one row per CLAIMED approval: the at-most-once record of an execution attempt. It is created in
--                         the same atomic batch that consumes the approval and moves the action to `executing`, carries
--                         the idempotency key handed to the executor, and a lease. An attempt whose outcome is not known
--                         (the process stopped, or the executor failed in an unknown way) is resolved by asking the
--                         executor what happened under that key, or by the owner: it is NEVER executed again.
-- operator_sandbox_items the SYNTHETIC SANDBOX the F9 executors act on: a local stand-in for a calendar and a task list.
--                         No real service, account or message is involved. Items are never removed (deletion is a
--                         status), and each effect records the idempotency key that produced it.

ALTER TABLE action_requests ADD COLUMN purpose TEXT CHECK (purpose IS NULL OR length(purpose) BETWEEN 1 AND 1000);
ALTER TABLE action_requests ADD COLUMN client_request_id TEXT;
CREATE UNIQUE INDEX idx_action_requests_client_request ON action_requests(user_id, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TRIGGER action_requests_purpose_fixed BEFORE UPDATE ON action_requests
WHEN NEW.purpose IS NOT OLD.purpose OR NEW.client_request_id IS NOT OLD.client_request_id
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

CREATE TABLE action_executions (
  id               TEXT PRIMARY KEY,
  action_id        TEXT NOT NULL UNIQUE REFERENCES action_requests(id),
  approval_id      TEXT NOT NULL UNIQUE REFERENCES action_approvals(id),
  user_id          TEXT NOT NULL REFERENCES users(id),
  idempotency_key  TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) = 64),
  executor         TEXT NOT NULL CHECK (executor IN ('internal', 'synthetic')),
  state            TEXT NOT NULL CHECK (state IN ('started', 'succeeded', 'failed', 'uncertain', 'reconciled_completed', 'reconciled_not_completed')),
  outcome_code     TEXT,
  started_at       TEXT NOT NULL,
  lease_until      TEXT NOT NULL,
  finished_at      TEXT,
  updated_at       TEXT NOT NULL
);

-- Created only by the claim: the approval must already be consumed for this action, by an action now executing.
CREATE TRIGGER action_executions_new BEFORE INSERT ON action_executions
WHEN NEW.state IS NOT 'started' OR NEW.finished_at IS NOT NULL
  OR NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.action_id AND user_id = NEW.user_id AND consumed_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'invalid_execution'); END;

-- started -> succeeded | failed | uncertain | reconciled_*; uncertain -> reconciled_*; everything else is final.
CREATE TRIGGER action_executions_change BEFORE UPDATE ON action_executions
WHEN NEW.id IS NOT OLD.id OR NEW.action_id IS NOT OLD.action_id OR NEW.approval_id IS NOT OLD.approval_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.executor IS NOT OLD.executor OR NEW.started_at IS NOT OLD.started_at
  OR NOT (
       (OLD.state = 'started' AND NEW.state IN ('succeeded', 'failed', 'uncertain', 'reconciled_completed', 'reconciled_not_completed'))
    OR (OLD.state = 'uncertain' AND NEW.state IN ('reconciled_completed', 'reconciled_not_completed'))
  )
BEGIN SELECT RAISE(ABORT, 'invalid_execution'); END;

CREATE TRIGGER action_executions_no_delete BEFORE DELETE ON action_executions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TABLE operator_sandbox_items (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  kind             TEXT NOT NULL CHECK (kind IN ('event', 'task')),
  title            TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  date             TEXT CHECK (date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  time             TEXT CHECK (time IS NULL OR time GLOB '[0-2][0-9]:[0-5][0-9]'),
  status           TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  created_by_key   TEXT NOT NULL UNIQUE,
  deleted_by_key   TEXT UNIQUE,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  CHECK ((status = 'deleted') = (deleted_by_key IS NOT NULL))
);

CREATE TRIGGER operator_sandbox_items_owner_only BEFORE INSERT ON operator_sandbox_items
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1) OR NEW.status IS NOT 'active'
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

CREATE TRIGGER operator_sandbox_items_change BEFORE UPDATE ON operator_sandbox_items
WHEN OLD.status = 'deleted' OR NEW.status IS NOT 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.kind IS NOT OLD.kind OR NEW.title IS NOT OLD.title
  OR NEW.date IS NOT OLD.date OR NEW.time IS NOT OLD.time OR NEW.created_by_key IS NOT OLD.created_by_key OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'invalid_sandbox_change'); END;

CREATE TRIGGER operator_sandbox_items_no_delete BEFORE DELETE ON operator_sandbox_items
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
