-- R7 integration foundation: provider availability (health) per connection.
--
-- A provider that cannot be reached (outage, timeout, server error) is NOT a credential problem: the connection stays
-- `connected`, its permissions stay as they are, and EVIE records the failure so the owner, the Integrations card and
-- the Today briefing can say the source is currently unavailable. The next successful check or import clears it.
-- Only a code and counts are stored, never a provider's response text.
ALTER TABLE integration_connections ADD COLUMN failure_code TEXT
  CHECK (failure_code IS NULL OR failure_code IN ('unreachable', 'timeout', 'server_error', 'rate_limited', 'unexpected'));
ALTER TABLE integration_connections ADD COLUMN last_failure_at TEXT;
ALTER TABLE integration_connections ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);

-- The change rule's copy-only exemption lists every plaintext column (F10.5); the new columns join it, so an update
-- of the health columns alone is not exempt and must, like every other change, advance the version.
DROP TRIGGER integration_connections_change;
CREATE TRIGGER integration_connections_change BEFORE UPDATE ON integration_connections
WHEN NOT (NEW.id IS OLD.id AND NEW.user_id IS OLD.user_id AND NEW.provider IS OLD.provider AND NEW.status IS OLD.status AND ((NEW.credential_ref IS OLD.credential_ref AND NOT (OLD.credential_ref IS NULL AND OLD.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS NOT OLD.credential_ref_ct)) OR (OLD.credential_ref IS NOT NULL AND NEW.credential_ref IS NULL AND NEW.credential_ref_ct IS NOT NULL AND NEW.credential_ref_ct IS OLD.credential_ref_ct AND EXISTS (SELECT 1 FROM encryption_commitment))) AND NEW.credential_expires_at IS OLD.credential_expires_at AND NEW.error_code IS OLD.error_code AND NEW.last_checked_at IS OLD.last_checked_at AND NEW.last_import_at IS OLD.last_import_at AND NEW.version IS OLD.version AND NEW.last_claim IS OLD.last_claim AND NEW.connected_at IS OLD.connected_at AND NEW.disconnected_at IS OLD.disconnected_at AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.failure_code IS OLD.failure_code AND NEW.last_failure_at IS OLD.last_failure_at AND NEW.consecutive_failures IS OLD.consecutive_failures)
  AND (OLD.status = 'disconnected'
  OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.provider IS NOT OLD.provider
  OR NEW.created_at IS NOT OLD.created_at OR NEW.connected_at IS NOT OLD.connected_at
  OR NEW.version IS NOT OLD.version + 1
  OR (NEW.status = 'connected' AND OLD.status <> 'connected'
      AND NOT EXISTS (SELECT 1 FROM emergency_switches WHERE name = 'integrations' AND enabled = 1 AND available = 1)))
BEGIN SELECT RAISE(ABORT, 'invalid_integration_change'); END;
