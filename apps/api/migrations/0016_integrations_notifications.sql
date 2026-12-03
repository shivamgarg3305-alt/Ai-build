-- F8: the integration framework (local mock providers only) and the notification foundation.
--
-- integrations switch      0012 created it OFF and UNAVAILABLE ("not built"). The framework now exists, so it becomes
--                          AVAILABLE but stays OFF: nothing integration-related can run until the owner turns it on
--                          (re-authenticated, audited). `recording` is untouched: still off and unavailable.
-- integration_connections  one row per connection to a provider. Disconnected is terminal (a reconnection after a
--                          disconnect is a new row with a new identity). It holds an opaque credential REFERENCE, never
--                          a secret. Connecting, and returning to `connected`, is refused by the database while the
--                          integrations switch is off.
-- integration_mock_credentials
--                          the MOCK PROVIDER's own side: which synthetic credential references it issued, and whether it
--                          still honours them. A real provider keeps this on its servers; it exists here only because the
--                          providers are local mocks. It holds no secret.
-- integration_records      imported data. Classified `imported` (never owner-stated), with its source, external id,
--                          retrieval time and content hash. Provenance never changes. The only change to its content is
--                          erasure (tombstone). Inserting requires the connection to be connected and the switch on.
-- Permissions for integrations are F2.6 `owner_permissions` rows with exact resources such as
-- `integration.mock_calendar.events` (no wildcard; the existing CHECK and triggers apply unchanged).
--
-- notifications            the owner's notification history: category, priority, the reason for the priority, how it was
--                          delivered (immediately, held for quiet hours, or kept in history because of a preference),
--                          its source, duplicate count, and read / snoozed / dismissed state. Text never contains
--                          imported content.
-- notification_preferences one row: quiet hours (with a time zone) and per-category preferences, as validated JSON.

-- The integrations switch becomes available, still off. The change trigger refuses availability changes, so it is
-- dropped and recreated unchanged around this one update.
DROP TRIGGER emergency_switches_change;
UPDATE emergency_switches SET available = 1, version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE name = 'integrations' AND available = 0 AND enabled = 0;
CREATE TRIGGER emergency_switches_change BEFORE UPDATE ON emergency_switches
WHEN NEW.name IS NOT OLD.name OR NEW.available IS NOT OLD.available
  OR NEW.enabled IS OLD.enabled OR NEW.version IS NOT OLD.version + 1
BEGIN SELECT RAISE(ABORT, 'switch_protected'); END;

CREATE TABLE integration_connections (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id),
  provider               TEXT NOT NULL CHECK (provider IN ('mock_calendar', 'mock_notes')),
  status                 TEXT NOT NULL CHECK (status IN ('connected', 'expired', 'error', 'disconnected')),
  credential_ref         TEXT,
  credential_expires_at  TEXT,
  error_code             TEXT,
  last_checked_at        TEXT,
  last_import_at         TEXT,
  version                INTEGER NOT NULL CHECK (version >= 1),
  last_claim             TEXT,
  connected_at           TEXT NOT NULL,
  disconnected_at        TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  CHECK ((status = 'disconnected') = (disconnected_at IS NOT NULL)),
  CHECK (status = 'disconnected' OR (credential_ref IS NOT NULL AND credential_expires_at IS NOT NULL)),
  CHECK (status <> 'disconnected' OR credential_ref IS NULL)
);
CREATE UNIQUE INDEX idx_integration_connections_live ON integration_connections(user_id, provider) WHERE status <> 'disconnected';

CREATE TRIGGER integration_connections_owner_only BEFORE INSERT ON integration_connections
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

CREATE TRIGGER integration_connections_new BEFORE INSERT ON integration_connections
WHEN NEW.status IS NOT 'connected' OR NEW.version IS NOT 1
  OR NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)
BEGIN SELECT RAISE(ABORT, 'integrations_disabled'); END;

CREATE TRIGGER integration_connections_change BEFORE UPDATE ON integration_connections
WHEN OLD.status = 'disconnected'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.provider IS NOT OLD.provider
  OR NEW.created_at IS NOT OLD.created_at OR NEW.connected_at IS NOT OLD.connected_at
  OR NEW.version IS NOT OLD.version + 1
  OR (NEW.status = 'connected' AND OLD.status <> 'connected'
      AND NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1))
BEGIN SELECT RAISE(ABORT, 'invalid_integration_change'); END;

CREATE TRIGGER integration_connections_no_delete BEFORE DELETE ON integration_connections
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TABLE integration_mock_credentials (
  ref             TEXT PRIMARY KEY,
  provider        TEXT NOT NULL CHECK (provider IN ('mock_calendar', 'mock_notes')),
  issued_at       TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  invalidated_at  TEXT
);

CREATE TABLE integration_records (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id),
  connection_id  TEXT NOT NULL REFERENCES integration_connections(id),
  provider       TEXT NOT NULL CHECK (provider IN ('mock_calendar', 'mock_notes')),
  scope          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('event', 'note')),
  external_id    TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 200),
  title          TEXT NOT NULL,
  body           TEXT NOT NULL,
  occurred_at    TEXT,
  retrieved_at   TEXT NOT NULL,
  content_hash   TEXT CHECK (content_hash IS NULL OR length(content_hash) = 64),
  screening      TEXT NOT NULL CHECK (screening IN ('clean', 'quarantined')),
  screening_rule TEXT,
  supersedes     TEXT REFERENCES integration_records(id),
  status         TEXT NOT NULL CHECK (status IN ('available', 'superseded', 'deleted')),
  excluded       INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  memory_id      TEXT REFERENCES memories(id),
  import_claim   TEXT,
  last_claim     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  erased_at      TEXT,
  CHECK ((status = 'deleted') = (erased_at IS NOT NULL)),
  CHECK (status <> 'deleted' OR (title = '' AND body = '' AND content_hash IS NULL AND occurred_at IS NULL)),
  CHECK (status = 'deleted' OR content_hash IS NOT NULL)
);
CREATE UNIQUE INDEX idx_integration_records_version ON integration_records(user_id, provider, scope, external_id, content_hash) WHERE status <> 'deleted';
CREATE UNIQUE INDEX idx_integration_records_current ON integration_records(user_id, provider, scope, external_id) WHERE status = 'available';
CREATE INDEX idx_integration_records_owner ON integration_records(user_id, provider, scope, status);

CREATE TRIGGER integration_records_new BEFORE INSERT ON integration_records
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM integration_connections WHERE id = NEW.connection_id AND user_id = NEW.user_id AND provider = NEW.provider AND status = 'connected')
  OR NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)
  OR NEW.status IS NOT 'available' OR NEW.erased_at IS NOT NULL OR NEW.memory_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'invalid_import'); END;

-- Provenance never changes. Content changes only by erasure. Deleted is terminal. A record can be superseded once (by a
-- newer retrieval of the same external item) and erased later; it can link to at most one memory candidate.
CREATE TRIGGER integration_records_change BEFORE UPDATE ON integration_records
WHEN OLD.status = 'deleted'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.connection_id IS NOT OLD.connection_id
  OR NEW.provider IS NOT OLD.provider OR NEW.scope IS NOT OLD.scope OR NEW.kind IS NOT OLD.kind
  OR NEW.external_id IS NOT OLD.external_id OR NEW.retrieved_at IS NOT OLD.retrieved_at
  OR NEW.screening IS NOT OLD.screening OR NEW.screening_rule IS NOT OLD.screening_rule
  OR NEW.supersedes IS NOT OLD.supersedes OR NEW.created_at IS NOT OLD.created_at OR NEW.import_claim IS NOT OLD.import_claim
  OR (NEW.status <> 'deleted' AND (NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR NEW.content_hash IS NOT OLD.content_hash OR NEW.occurred_at IS NOT OLD.occurred_at))
  OR (NEW.status IS NOT OLD.status AND NOT ((OLD.status = 'available' AND NEW.status IN ('superseded', 'deleted')) OR (OLD.status = 'superseded' AND NEW.status = 'deleted')))
  OR (OLD.memory_id IS NOT NULL AND NEW.memory_id IS NOT OLD.memory_id AND NEW.status <> 'deleted')
BEGIN SELECT RAISE(ABORT, 'invalid_record_change'); END;

CREATE TRIGGER integration_records_no_delete BEFORE DELETE ON integration_records
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TABLE notifications (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  category          TEXT NOT NULL CHECK (category IN ('security', 'integration', 'memory', 'life', 'system')),
  priority          TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  title             TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body              TEXT NOT NULL CHECK (length(body) <= 1000),
  reason            TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  delivery          TEXT NOT NULL CHECK (delivery IN ('immediate', 'quiet_hours', 'preference')),
  delivery_note     TEXT NOT NULL,
  source_type       TEXT NOT NULL CHECK (source_type IN ('system', 'security', 'integration', 'memory', 'life')),
  source_ref        TEXT,
  signal            TEXT NOT NULL,
  dedupe_key        TEXT NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  deliver_at        TEXT NOT NULL,
  read_at           TEXT,
  snoozed_until     TEXT,
  dismissed_at      TEXT,
  occurrences       INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  last_occurred_at  TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX idx_notifications_owner ON notifications(user_id, deliver_at);
CREATE INDEX idx_notifications_dedupe ON notifications(user_id, dedupe_key, created_at);

CREATE TRIGGER notifications_owner_only BEFORE INSERT ON notifications
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;

-- What a notification said, why, and where it came from never change; only its read / snoozed / dismissed state and
-- its duplicate count do. History is kept.
CREATE TRIGGER notifications_history BEFORE UPDATE ON notifications
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.category IS NOT OLD.category OR NEW.priority IS NOT OLD.priority
  OR NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR NEW.reason IS NOT OLD.reason
  OR NEW.delivery IS NOT OLD.delivery OR NEW.delivery_note IS NOT OLD.delivery_note
  OR NEW.source_type IS NOT OLD.source_type OR NEW.source_ref IS NOT OLD.source_ref OR NEW.signal IS NOT OLD.signal
  OR NEW.dedupe_key IS NOT OLD.dedupe_key OR NEW.deliver_at IS NOT OLD.deliver_at OR NEW.created_at IS NOT OLD.created_at
  OR NEW.occurrences < OLD.occurrences
BEGIN SELECT RAISE(ABORT, 'notification_history'); END;

CREATE TRIGGER notifications_no_delete BEFORE DELETE ON notifications
BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TABLE notification_preferences (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  preferences TEXT NOT NULL,
  version     INTEGER NOT NULL CHECK (version >= 1),
  updated_at  TEXT NOT NULL
);

CREATE TRIGGER notification_preferences_owner_only BEFORE INSERT ON notification_preferences
WHEN NEW.user_id IS NOT (SELECT user_id FROM owner_binding WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'owner_required'); END;
