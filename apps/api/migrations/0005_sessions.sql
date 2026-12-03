-- F2.2: session lifecycle (PAPPU F2 v2.3 specification, milestone F2.2).
--
-- last_seen_at  Last authenticated use, for the 7-day idle timeout (written at most once a minute per session).
-- auth_time     When the owner last proved the password on this session (sign-in, registration, re-authentication
--               or password change). Sensitive operations require it to be within the last 10 minutes.
-- device_label  A coarse, self-reported label derived from the User-Agent ("Chrome on Linux"). Display only; it is
--               never used for any security decision.
-- rotated_from  The id of the session this one replaced, when the token was rotated (re-authentication, password
--               change, or a sign-in that presented an existing session). Kept for the device list and diagnosis.
--
-- Sessions created before F2.2 get last_seen_at and auth_time = created_at: their idle clock starts from creation,
-- and their authentication is old, so any sensitive operation asks for the password again.
ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;
ALTER TABLE sessions ADD COLUMN auth_time TEXT;
ALTER TABLE sessions ADD COLUMN device_label TEXT;
ALTER TABLE sessions ADD COLUMN rotated_from TEXT;
UPDATE sessions SET last_seen_at = created_at, auth_time = created_at WHERE last_seen_at IS NULL OR auth_time IS NULL;
