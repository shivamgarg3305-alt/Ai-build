// Duplicate-safe retries for /respond (F4, migration 0013).
//
// A client tags each send with its own `clientRequestId` and reuses it for every retry of that send. The server keeps
// one exchange_requests row per (owner, clientRequestId):
//
//   claim      INSERT ... ON CONFLICT DO NOTHING: exactly one request wins the id, with a random claim token.
//   replay     a later request with the same id finds it 'completed' and gets the STORED exchange back: no second
//              provider call, no duplicate messages, the same sequence numbers.
//   in flight  a request finds it 'pending' and recent: 409 request_in_progress (retry shortly).
//   recovery   'failed', or 'pending' older than the stale limit (the server stopped mid-request): the request reclaims
//              it with a new claim token (compare-and-swap), and only the newest claim holder can store a reply, so an
//              old worker that wakes up late stores nothing.
//   misuse     the same id with a different conversation or message: 409 request_id_reused (it is never re-pointed).
//
// The request row is completed in the same atomic batch that stores the messages (conversations.appendExchange).
// Rows hold ids, hashes, status and counts only: never message text.
//
// F10.12: while encrypted storage is on, the claim also stores request_mac, a keyed hash (owner's index key) of the same
// input, and every retry must match it as well as the unkeyed request_hash.
// F10.12 Stage B (decision D3): the unkeyed request_hash is cleared once a request has not changed for
// REQUEST_HASH_RETENTION_DAYS (migration 0024 enforces the same period). A request whose unkeyed hash is cleared is then
// matched by its keyed hash alone; one with neither can never match again (a reused id is refused, never replayed).
import { respondResponseSchema, type RespondResponse } from '@assistant/shared';
import { exchangeRequestMacMatches } from '../crypto/keyed-lookup';
import { ownerKeys, sealerFor } from '../crypto/dual-write';
import { readerFor } from '../crypto/encrypted-read';
import type { Database } from '../db/types';
import { AppError } from '../errors';
import { sha256Hex } from './layers';

export interface ClaimedRequest {
  id: string;
  claim: string;
}

interface RequestRow {
  id: string;
  request_hash: string | null;
  request_mac: string | null;
  status: 'pending' | 'completed' | 'failed';
  claim: string;
  conversation_id: string | null;
  user_message_id: string | null;
  reply_message_id: string | null;
  context: string | null;
  updated_at: string;
}

/** What a request id is bound to: the conversation and the message (hashed, never stored). */
/** Decision D3: days a request's unkeyed hash is kept after its last change (migration 0024 refuses earlier clearing). */
export const REQUEST_HASH_RETENTION_DAYS = 7;

/**
 * Clears the owner's unkeyed request hashes that are past the retention period (the row, its keyed hash and every
 * other column stay; a completed request remains final in every other respect). Returns how many were cleared.
 */
export async function clearExpiredRequestHashes(db: Database, userId: string, now: Date): Promise<number> {
  const ts = now.toISOString();
  const { changes } = await db.run(
    `UPDATE exchange_requests SET request_hash = NULL, request_hash_cleared_at = ?
     WHERE user_id = ? AND request_hash IS NOT NULL AND julianday(?) >= julianday(updated_at) + ?`,
    [ts, userId, ts, REQUEST_HASH_RETENTION_DAYS],
  );
  return changes;
}

export const requestInput = (conversationId: string | undefined, message: string) => `pappu.exchange-request.v1\n${conversationId ?? 'new'}\n${message}`;
export const requestHash = (conversationId: string | undefined, message: string) => sha256Hex(requestInput(conversationId, message));

const inProgress = () => new AppError(409, 'request_in_progress', 'This message is still being answered. Try again in a moment.', { retryable: true, retryAfterSeconds: 2 });
const reused = () => new AppError(409, 'request_id_reused', 'This request id was already used for a different message.', { retryable: false });
const keysUnavailable = () => new AppError(503, 'encryption_unavailable', 'Encrypted storage is active but its keys could not be loaded. Nothing was saved.');

/**
 * Whether a stored request row is the SAME request: its unkeyed hash, and (F10.12) its keyed request_mac whenever the
 * row has one (under whichever key version made it). A row with a keyed hash is never accepted on the unkeyed hash alone.
 */
async function sameRequest(db: Database, userId: string, row: RequestRow, hash: string, input: string): Promise<boolean> {
  // Cleared after the retention period: only the keyed hash can still identify the request (never NULL = NULL).
  if (row.request_hash === null ? row.request_mac === null : row.request_hash !== hash) return false;
  if (row.request_mac === null) return true;
  const keys = await ownerKeys(db, userId).catch(() => {
    throw keysUnavailable();
  });
  return exchangeRequestMacMatches(keys, userId, input, row.request_mac);
}

/**
 * Claims the client's request id, or explains why it cannot be claimed. Returns the claim, or the row of a completed
 * request (to replay). `staleMs`: a pending claim older than this is treated as interrupted and may be reclaimed.
 */
export async function claimRequest(
  db: Database,
  userId: string,
  clientRequestId: string,
  hash: string,
  now: Date,
  staleMs: number,
  /** F10.12: the request input (requestInput), for the keyed request_mac. */
  input: string,
): Promise<{ claimed: ClaimedRequest } | { completed: RequestRow }> {
  const ts = now.toISOString();
  const id = crypto.randomUUID();
  const claim = crypto.randomUUID();
  // Null in state 'plaintext'; while encrypted storage is on, migration 0023 refuses a claim without it.
  const sealer = await sealerFor(db, userId);
  const mac = await sealer.appHash('exchange_requests', 'request_mac', input);
  await clearExpiredRequestHashes(db, userId, now);
  // F10.12 Stage C preparation (owner decision 1): after commitment a request is stored with its KEYED hash only; its
  // unkeyed hash is never written (recorded as cleared at creation; migration 0025 allows exactly this).
  const stored = sealer.stored(hash);
  await db.run(
    `INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, request_mac, status, claim, created_at, updated_at, request_hash_cleared_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT(user_id, client_request_id) DO NOTHING`,
    [id, userId, clientRequestId, stored, mac, claim, ts, ts, stored === null ? ts : null],
  );
  const row = await db.first<RequestRow>(
    'SELECT id, request_hash, request_mac, status, claim, conversation_id, user_message_id, reply_message_id, context, updated_at FROM exchange_requests WHERE user_id = ? AND client_request_id = ?',
    [userId, clientRequestId],
  );
  if (!row) throw new AppError(503, 'request_unavailable', 'The request could not be recorded. Please try again.', { retryable: true });
  if (!(await sameRequest(db, userId, row, hash, input))) throw reused();
  if (row.claim === claim) return { claimed: { id: row.id, claim } };
  if (row.status === 'completed') return { completed: row };
  const stale = row.status === 'failed' || Date.parse(row.updated_at) + staleMs <= now.getTime();
  if (!stale) throw inProgress();
  // Reclaim (compare-and-swap on the previous claim): exactly one retry takes over an interrupted or failed request.
  const next = crypto.randomUUID();
  const { changes } = await db.run(
    "UPDATE exchange_requests SET claim = ?, status = 'pending', error_code = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND claim = ? AND status <> 'completed'",
    [next, ts, row.id, userId, row.claim],
  );
  if (changes === 0) throw inProgress();
  return { claimed: { id: row.id, claim: next } };
}

/** Records that this claim's attempt failed, so a retry can reclaim it at once. Only the current claim holder can. */
export async function markFailed(db: Database, userId: string, request: ClaimedRequest, errorCode: string, now: Date): Promise<void> {
  await db.run(
    "UPDATE exchange_requests SET status = 'failed', error_code = ?, updated_at = ? WHERE id = ? AND user_id = ? AND claim = ? AND status = 'pending'",
    [errorCode.slice(0, 64), now.toISOString(), request.id, userId, request.claim],
  );
}

/** True when this claim no longer holds the request (a retry took it over). */
export async function claimLost(db: Database, userId: string, request: ClaimedRequest): Promise<boolean> {
  return (await db.first('SELECT id FROM exchange_requests WHERE id = ? AND user_id = ? AND claim = ?', [request.id, userId, request.claim])) === null;
}

/**
 * The stored result of a completed request, rebuilt from the stored messages (owner-scoped). If the conversation was
 * deleted since, there is nothing to replay: 404, exactly as for any missing conversation.
 */
export async function replayCompleted(db: Database, userId: string, row: RequestRow): Promise<RespondResponse> {
  const messages = await (await readerFor(db, userId)).open('messages', await db.all<{ id: string; seq: number; content: string; metadata: string }>(
    'SELECT id, seq, content, metadata FROM messages WHERE id IN (?, ?) AND user_id = ?',
    [row.user_message_id ?? '', row.reply_message_id ?? '', userId],
  ));
  const reply = messages.find((m) => m.id === row.reply_message_id);
  const user = messages.find((m) => m.id === row.user_message_id);
  if (!reply || !user || !row.conversation_id) throw AppError.notFound('Conversation not found.');
  const meta = JSON.parse(reply.metadata) as { complete?: boolean; finishReason?: string; trace?: unknown; sources?: unknown; specialist?: unknown };
  const context = JSON.parse(row.context ?? '{}') as { received?: number; sent?: number; dropped?: number };
  const dropped = context.dropped ?? 0;
  return respondResponseSchema.parse({
    conversationId: row.conversation_id,
    seq: { user: user.seq, reply: reply.seq },
    replayed: true,
    message: { id: reply.id, role: 'assistant', content: reply.content },
    complete: meta.complete !== false,
    finishReason: meta.finishReason ?? 'stop',
    trace: meta.trace,
    ...(meta.sources ? { sources: meta.sources } : {}),
    ...(meta.specialist ? { specialist: meta.specialist } : {}),
    context: { received: context.received ?? 0, sent: context.sent ?? 0, dropped, truncated: dropped > 0 },
  });
}
