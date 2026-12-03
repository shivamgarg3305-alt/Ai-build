-- F2.6: owner permissions and the action authorization lifecycle.
--
-- The legacy `permissions` and `actions` tables (0001) are left untouched: they were never used, are empty, and their
-- CHECK constraints cannot express this lifecycle. The tables below replace them for all new code.
--
-- owner_permissions   one row per (owner, capability, resource) grant. Capabilities are independent: read, analyse,
--                     prepare, execute, delete. No wildcard resources. Every state change bumps `version`, so an approval
--                     that recorded the versions it relied on is invalidated by ANY later change (disable, re-enable,
--                     revoke). 'revoked' is terminal; a new grant is a new row.
-- action_requests     proposed -> prepared -> awaiting_approval -> approved | rejected -> executing -> completed | failed,
--                     and cancelled | expired before execution. Transitions are enforced HERE, not only in code.
-- action_approvals    one explicit owner approval, bound to the exact payload hash, the approving session lineage, the
--                     permission versions, and an expiry. Single use: consumed_at is set once and never cleared.
--
-- Every row belongs to the designated owner (owner_binding): EVIE is single-owner, and the database refuses others.

CREATE TABLE owner_permissions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  capability  TEXT NOT NULL CHECK (capability IN ('read', 'analyse', 'prepare', 'execute', 'delete')),
  resource    TEXT NOT NULL CHECK (length(resource) BETWEEN 1 AND 64 AND resource GLOB '[a-z]*' AND resource NOT GLOB '*[^a-z0-9_.]*'),
  state       TEXT NOT NULL CHECK (state IN ('enabled', 'disabled', 'revoked')),
  version     INTEGER NOT NULL CHECK (version >= 1),
  -- A fresh random token written by every change: the change's audit entry is conditional on THIS token, so a request
  -- that lost a race can never record (or report) the winner's change as its own.
  last_claim  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  revoked_at  TEXT
);
CREATE UNIQUE INDEX idx_owner_permissions_live ON owner_permissions(user_id, capability, resource) WHERE state <> 'revoked';

CREATE TABLE action_requests (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  type          TEXT NOT NULL,
  resource      TEXT NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('owner', 'assistant')),
  status        TEXT NOT NULL CHECK (status IN ('proposed', 'prepared', 'awaiting_approval', 'approved', 'rejected', 'executing', 'completed', 'failed', 'cancelled', 'expired')),
  payload       TEXT NOT NULL,
  payload_hash  TEXT NOT NULL CHECK (length(payload_hash) = 64),
  summary       TEXT NOT NULL,
  approval_id   TEXT,
  result        TEXT,
  error_code    TEXT,
  revision      INTEGER NOT NULL CHECK (revision >= 1),
  last_claim    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE INDEX idx_action_requests_owner ON action_requests(user_id, status, created_at);

CREATE TABLE action_approvals (
  id                TEXT PRIMARY KEY,
  action_id         TEXT NOT NULL REFERENCES action_requests(id),
  user_id           TEXT NOT NULL REFERENCES users(id),
  session_lineage   TEXT NOT NULL,
  payload_hash      TEXT NOT NULL CHECK (length(payload_hash) = 64),
  permissions       TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  consumed_at       TEXT,
  consumed_claim    TEXT
);
CREATE INDEX idx_action_approvals_action ON action_approvals(action_id);

-- Single owner -----------------------------------------------------------------------------------------------------
CREATE TRIGGER owner_permissions_owner_only BEFORE INSERT ON owner_permissions
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

CREATE TRIGGER action_requests_owner_only BEFORE INSERT ON action_requests
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

-- Permissions: a new grant starts enabled at version 1; changes bump the version by exactly one; identity and
-- ownership never change; revoked is terminal; nothing is deleted.
CREATE TRIGGER owner_permissions_new BEFORE INSERT ON owner_permissions
WHEN NEW.state IS NOT 'enabled' OR NEW.version IS NOT 1 OR NEW.revoked_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_permission_change'); END;

CREATE TRIGGER owner_permissions_change BEFORE UPDATE ON owner_permissions
WHEN OLD.state = 'revoked'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.capability IS NOT OLD.capability OR NEW.resource IS NOT OLD.resource
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.state IS OLD.state
  OR NEW.version IS NOT OLD.version + 1
  OR (NEW.state = 'revoked') IS NOT (NEW.revoked_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'invalid_permission_change'); END;

CREATE TRIGGER owner_permissions_no_delete BEFORE DELETE ON owner_permissions
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Actions: a new request is 'proposed'; only the allowed transitions; terminal states are frozen; the payload changes
-- only while returning to 'prepared' (which drops any approval); 'executing' requires a consumed approval of THIS
-- payload; every update bumps `revision` by exactly one (compare-and-swap); identity and ownership never change;
-- nothing is deleted.
CREATE TRIGGER action_requests_new BEFORE INSERT ON action_requests
WHEN NEW.status IS NOT 'proposed' OR NEW.approval_id IS NOT NULL OR NEW.revision IS NOT 1
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

CREATE TRIGGER action_requests_transition BEFORE UPDATE ON action_requests
WHEN OLD.status IN ('rejected', 'completed', 'failed', 'cancelled', 'expired')
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.type IS NOT OLD.type OR NEW.resource IS NOT OLD.resource
  OR NEW.origin IS NOT OLD.origin OR NEW.created_at IS NOT OLD.created_at
  OR NEW.revision IS NOT OLD.revision + 1
  OR (NEW.status IS NOT OLD.status AND NOT (
       (OLD.status = 'proposed' AND NEW.status IN ('prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'prepared' AND NEW.status IN ('awaiting_approval', 'cancelled', 'expired'))
    OR (OLD.status = 'awaiting_approval' AND NEW.status IN ('approved', 'rejected', 'prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'approved' AND NEW.status IN ('executing', 'prepared', 'cancelled', 'expired'))
    OR (OLD.status = 'executing' AND NEW.status IN ('completed', 'failed'))
  ))
  OR ((NEW.payload IS NOT OLD.payload OR NEW.payload_hash IS NOT OLD.payload_hash) AND (NEW.status IS NOT 'prepared' OR NEW.approval_id IS NOT NULL))
  OR (NEW.status = 'approved' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_hash = NEW.payload_hash AND consumed_at IS NULL))
  OR (NEW.status = 'executing' AND NOT EXISTS (
       SELECT 1 FROM action_approvals WHERE id = NEW.approval_id AND action_id = NEW.id AND payload_hash = NEW.payload_hash AND consumed_at IS NOT NULL))
  OR (NEW.status IN ('prepared', 'awaiting_approval') AND NEW.approval_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'invalid_transition'); END;

CREATE TRIGGER action_requests_no_delete BEFORE DELETE ON action_requests
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

-- Approvals: same owner as the action, for the action's CURRENT payload, while it awaits approval; consumed once.
CREATE TRIGGER action_approvals_new BEFORE INSERT ON action_approvals
WHEN NEW.consumed_at IS NOT NULL OR NEW.consumed_claim IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM action_requests WHERE id = NEW.action_id AND user_id = NEW.user_id AND payload_hash = NEW.payload_hash AND status = 'awaiting_approval')
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

CREATE TRIGGER action_approvals_consume_once BEFORE UPDATE ON action_approvals
WHEN OLD.consumed_at IS NOT NULL
  OR NEW.consumed_at IS NULL OR NEW.consumed_claim IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.action_id IS NOT OLD.action_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.session_lineage IS NOT OLD.session_lineage OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.permissions IS NOT OLD.permissions OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'invalid_approval'); END;

CREATE TRIGGER action_approvals_no_delete BEFORE DELETE ON action_approvals
BEGIN SELECT RAISE(ABORT, 'append_only'); END;
