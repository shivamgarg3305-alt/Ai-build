-- F2.7: emergency kill switches.
--
-- One row per capability that can be switched off in an emergency. `enabled` = the capability may run. Switches for
-- capabilities that do not exist yet (integrations, recording) are created OFF and UNAVAILABLE: the database refuses to
-- turn them on until a later migration makes them available. Every change bumps `version` (compare-and-swap) and
-- records a random `last_claim`, so a change's audit entry can prove it was this request's own change.
--
-- The switches are read from the database on every check (no cache), so turning one off takes effect on the next
-- request. The server operator can also force switches off with EMERGENCY_DISABLE (env); that override cannot be undone
-- through the API at all.

CREATE TABLE emergency_switches (
  name        TEXT PRIMARY KEY CHECK (name IN ('ai_responses', 'action_execution', 'permission_grants', 'device_enrollment', 'integrations', 'recording')),
  enabled     INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  available   INTEGER NOT NULL CHECK (available IN (0, 1)),
  version     INTEGER NOT NULL CHECK (version >= 1),
  last_claim  TEXT,
  updated_at  TEXT NOT NULL,
  CHECK (enabled = 0 OR available = 1)
);

INSERT INTO emergency_switches (name, enabled, available, version, updated_at) VALUES
  ('ai_responses',      1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('action_execution',  1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('permission_grants', 1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('device_enrollment', 1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('integrations',      0, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('recording',         0, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- The set of switches is fixed by migrations: no new rows, no deletions.
CREATE TRIGGER emergency_switches_no_insert BEFORE INSERT ON emergency_switches
BEGIN SELECT RAISE(ABORT, 'switch_protected'); END;

CREATE TRIGGER emergency_switches_no_delete BEFORE DELETE ON emergency_switches
BEGIN SELECT RAISE(ABORT, 'switch_protected'); END;

-- A change flips `enabled`, bumps the version by exactly one and never changes identity or availability.
CREATE TRIGGER emergency_switches_change BEFORE UPDATE ON emergency_switches
WHEN NEW.name IS NOT OLD.name OR NEW.available IS NOT OLD.available
  OR NEW.enabled IS OLD.enabled OR NEW.version IS NOT OLD.version + 1
BEGIN SELECT RAISE(ABORT, 'switch_protected'); END;
