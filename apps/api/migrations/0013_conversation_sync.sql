-- F4: permanent conversations and the synchronisation foundation.
--
-- 1. messages.seq: a server-assigned, per-conversation sequence number (1, 2, 3, ...). It is the conversation's
--    authoritative order and the cursor devices sync with ("give me everything after seq N"). Existing messages are
--    numbered in their existing order (created_at, then insertion order). New messages get the next number: either the
--    writer supplies exactly MAX(seq) + 1, or it supplies nothing and the database assigns it. Any other value is
--    refused, the unique index forbids duplicates, and a number never changes once assigned.
-- 2. exchange_requests: duplicate-safe retries. A client tags each message it sends with its own request id; the first
--    request with that id claims it, a retry of a completed request gets the stored reply back (nothing is sent to a
--    provider again, nothing is stored twice), and an interrupted request can be reclaimed once it is stale.
--
-- Upgrade-safe: no table is rebuilt and no row is deleted.

ALTER TABLE messages ADD COLUMN seq INTEGER;

UPDATE messages SET seq = (
  SELECT n FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at, rowid) AS n FROM messages
  ) numbered WHERE numbered.id = messages.id
);

CREATE UNIQUE INDEX idx_messages_conversation_seq ON messages(conversation_id, seq) WHERE seq IS NOT NULL;

-- A supplied sequence number must be exactly the next one.
CREATE TRIGGER messages_seq_next BEFORE INSERT ON messages
WHEN NEW.seq IS NOT NULL
  AND NEW.seq IS NOT (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'sequence_conflict'); END;

-- No number supplied: the database assigns the next one (same statement, so it cannot interleave).
CREATE TRIGGER messages_seq_assign AFTER INSERT ON messages
WHEN NEW.seq IS NULL
BEGIN
  UPDATE messages SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = NEW.conversation_id) WHERE id = NEW.id;
END;

-- Once assigned, a sequence number never changes.
CREATE TRIGGER messages_seq_immutable BEFORE UPDATE OF seq ON messages
WHEN OLD.seq IS NOT NULL AND NEW.seq IS NOT OLD.seq
BEGIN SELECT RAISE(ABORT, 'sequence_immutable'); END;

CREATE TABLE exchange_requests (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id  TEXT NOT NULL CHECK (length(client_request_id) BETWEEN 8 AND 64),
  -- SHA-256 of what was asked (conversation + message): a request id can never be reused for different content.
  request_hash       TEXT NOT NULL CHECK (length(request_hash) = 64),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  claim              TEXT NOT NULL,
  conversation_id    TEXT,
  user_message_id    TEXT,
  reply_message_id   TEXT,
  -- Counts only (received / sent / dropped), never message text.
  context            TEXT,
  error_code         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (user_id, client_request_id)
);
CREATE INDEX idx_exchange_requests_owner ON exchange_requests(user_id, created_at);

CREATE TRIGGER exchange_requests_owner_immutable BEFORE UPDATE OF user_id, client_request_id, request_hash ON exchange_requests
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.client_request_id IS NOT OLD.client_request_id OR NEW.request_hash IS NOT OLD.request_hash
BEGIN SELECT RAISE(ABORT, 'owner_immutable'); END;

-- A completed request is final: it is the record that the exchange was stored, and replays rely on it.
CREATE TRIGGER exchange_requests_completed_final BEFORE UPDATE ON exchange_requests
WHEN OLD.status = 'completed'
BEGIN SELECT RAISE(ABORT, 'request_completed'); END;
