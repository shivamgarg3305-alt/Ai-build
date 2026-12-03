-- F2.2.1 (review finding N2): session lineage.
--
-- Rotation (re-authentication, password change, sign-in on the same browser) replaces a session row with a new one
-- and deletes the old row in the same batch, so after A -> B -> C nothing links A to C any more. A re-authentication
-- that lost a rotation race must still be able to tell "my session was rotated (the browser holds a newer cookie)"
-- from "my session was revoked". lineage_id is that link: set to the session's own id when it is created by a password
-- proof, and copied unchanged by every rotation. A live row with the same lineage_id (same user, within its absolute
-- and idle limits) means the session was rotated, however many times; no live row means it was revoked or expired.
-- One indexed lookup answers it: there is no chain to walk. It grants nothing: the old token stays dead.
--
-- Existing sessions start their own lineage (lineage_id = id). No session is changed or revoked otherwise.
ALTER TABLE sessions ADD COLUMN lineage_id TEXT;
UPDATE sessions SET lineage_id = id WHERE lineage_id IS NULL;
CREATE INDEX idx_sessions_lineage ON sessions(lineage_id);
