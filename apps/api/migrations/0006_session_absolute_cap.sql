-- F2.2 (review finding R4): enforce the approved 30-day absolute session lifetime on sessions that already exist.
--
-- Before F2.2, SESSION_TTL_HOURS allowed lifetimes of up to 90 days, so a session issued then could carry an
-- expires_at far beyond the new limit. This caps every stored expiry at created_at + 30 days. Sessions already within
-- the limit are untouched, and no session is revoked here: one past its capped expiry simply ends at its next use,
-- exactly like any other expired session. The application enforces the same cap at runtime
-- (src/auth/sessions.ts, effectiveExpiryMs), so this holds even where this migration has not run.
--
-- Timestamps are the application's fixed ISO 8601 format (YYYY-MM-DDTHH:MM:SS.sssZ), which strftime reproduces, so
-- the text comparison is a correct time comparison.
UPDATE sessions
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+30 days')
WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+30 days');
