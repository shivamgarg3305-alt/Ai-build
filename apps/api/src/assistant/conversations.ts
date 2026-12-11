// Server-owned conversations (F2.4) and their synchronisation foundation (F4).
//
// Every function takes the owner's user id from the server-side session and scopes EVERY statement by it, including
// nested records (messages carry their own user_id and are matched on both the conversation and the owner). A
// conversation that does not exist and one that belongs to another owner are indistinguishable to the caller: both
// read as null / false, and the routes turn both into the same 404 with no data. Migration 0009 is the second layer:
// its triggers refuse a message whose owner differs from its conversation's, and any change of ownership.
//
// F4: every message has a server-assigned, per-conversation sequence number (`seq`, migration 0013). It is the
// authoritative order and the sync cursor: a device that has seen up to seq N asks for everything after N. Sequence
// numbers are assigned inside the same atomic batch as the messages, so concurrent exchanges never share or skip one.
import { replySourcesSchema, replySpecialistSchema, type StoredMessage } from '@assistant/shared';
import { journaledDeletion } from '../journal/deletion-journal';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { Database, SqlStatement } from '../db/types';

export interface ConversationRow {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationSummary extends ConversationRow {
  messageCount: number;
  /** Highest sequence number in the conversation (0 when empty): what a fully synced device has seen. */
  lastSeq: number;
}

export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

const CONVERSATION_COLUMNS = 'id, title, created_at AS createdAt, updated_at AS updatedAt';
export const TITLE_MAX_CHARS = 80;

/** A title from the first message: one line, at most TITLE_MAX_CHARS characters. */
export function titleFrom(message: string): string {
  const line = message.replace(/\s+/g, ' ').trim();
  return line.length <= TITLE_MAX_CHARS ? line : `${line.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

/** The owner's conversation with this id, or null (also when it belongs to someone else). */
export async function findConversation(db: Database, userId: string, id: string): Promise<ConversationRow | null> {
  return (await readerFor(db, userId)).openOne('conversations', await db.first<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL`,
    [id, userId],
  ));
}

/** The owner's most recently active conversation, or null. */
export async function latestConversation(db: Database, userId: string): Promise<ConversationRow | null> {
  return (await readerFor(db, userId)).openOne('conversations', await db.first<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE user_id = ? AND archived_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    [userId],
  ));
}

/** The owner's conversations, most recently active first. */
export async function listConversations(db: Database, userId: string, limit: number): Promise<ConversationSummary[]> {
  return (await readerFor(db, userId)).open('conversations', await db.all<ConversationSummary>(
    `SELECT c.id, c.title, c.created_at AS createdAt, c.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.user_id = c.user_id) AS messageCount,
            (SELECT COALESCE(MAX(m.seq), 0) FROM messages m WHERE m.conversation_id = c.id AND m.user_id = c.user_id) AS lastSeq
     FROM conversations c WHERE c.user_id = ? AND c.archived_at IS NULL
     ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?`,
    [userId, limit],
  ));
}

/**
 * The last `limit` user/assistant messages of the owner's conversation, oldest first, and how many exist in total
 * (so the caller can say honestly how many were left out).
 */
export async function loadHistory(db: Database, userId: string, conversationId: string, limit: number): Promise<{ total: number; messages: HistoryMessage[] }> {
  const where = "conversation_id = ? AND user_id = ? AND role IN ('user', 'assistant')";
  const total = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`, [conversationId, userId]))?.n ?? 0;
  const rows = await (await readerFor(db, userId)).open('messages', await db.all<HistoryMessage & { id: string }>(
    `SELECT id, role, content FROM messages WHERE ${where} ORDER BY seq DESC LIMIT ?`,
    [conversationId, userId, limit],
  ));
  return { total, messages: rows.reverse().map(({ role, content }) => ({ role, content })) };
}

interface MessageRow {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  metadata: string;
}

/** R5: the sources recorded with a reply (ids only), when they are well formed. */
function sourcesOf(metadata: string): StoredMessage['sources'] {
  try {
    const parsed = replySourcesSchema.safeParse((JSON.parse(metadata) as { sources?: unknown }).sources);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Principle 25: the specialist role recorded with a reply, when well formed. */
function specialistOf(metadata: string): StoredMessage['specialist'] {
  try {
    const parsed = replySpecialistSchema.safeParse((JSON.parse(metadata) as { specialist?: unknown }).specialist);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const toStored = ({ metadata, ...m }: MessageRow): StoredMessage => {
  const sources = m.role === 'assistant' ? sourcesOf(metadata) : undefined;
  const specialist = m.role === 'assistant' ? specialistOf(metadata) : undefined;
  return { ...m, complete: completeOf(metadata), ...(sources ? { sources } : {}), ...(specialist ? { specialist } : {}) };
};

/** The last `limit` user/assistant messages of the owner's conversation, in sequence order. */
export async function listMessages(db: Database, userId: string, conversationId: string, limit: number): Promise<StoredMessage[]> {
  const rows = await (await readerFor(db, userId)).open('messages', await db.all<MessageRow>(
    `SELECT id, seq, role, content, created_at AS createdAt, metadata FROM messages
     WHERE conversation_id = ? AND user_id = ? AND role IN ('user', 'assistant')
     ORDER BY seq DESC LIMIT ?`,
    [conversationId, userId, limit],
  ));
  return rows.reverse().map(toStored);
}

/**
 * F4 delta sync: the owner's messages with seq > `after`, in order, at most `limit`. `hasMore` tells the device to ask
 * again from the last seq it received. Idempotent and safe to repeat: the same cursor always returns the same messages.
 */
export async function messagesAfter(db: Database, userId: string, conversationId: string, after: number, limit: number): Promise<{ messages: StoredMessage[]; lastSeq: number; hasMore: boolean }> {
  const rows = await (await readerFor(db, userId)).open('messages', await db.all<MessageRow>(
    `SELECT id, seq, role, content, created_at AS createdAt, metadata FROM messages
     WHERE conversation_id = ? AND user_id = ? AND seq > ? AND role IN ('user', 'assistant')
     ORDER BY seq LIMIT ?`,
    [conversationId, userId, after, limit + 1],
  ));
  const page = rows.slice(0, limit);
  const lastSeq = (await db.first<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE conversation_id = ? AND user_id = ?', [conversationId, userId]))?.n ?? 0;
  return { messages: page.map(toStored), lastSeq, hasMore: rows.length > limit };
}

function completeOf(metadata: string): boolean {
  try {
    const parsed = JSON.parse(metadata) as { complete?: unknown };
    return parsed.complete !== false;
  } catch {
    return true;
  }
}

export interface Exchange {
  /** An existing conversation of this owner, or a new id to create with this exchange. */
  conversationId: string;
  create: boolean;
  userMessage: string;
  reply: { content: string; metadata: Record<string, unknown> };
  /** F4: the idempotency claim this exchange completes (exchange_requests). Only the current claim holder can store. */
  request?: { id: string; claim: string; context: Record<string, number> };
}

export interface StoredExchange {
  userMessageId: string;
  replyId: string;
  userSeq: number;
  replySeq: number;
}

/**
 * Stores one answered exchange (the owner's message and the reply) in ONE atomic batch, with consecutive sequence
 * numbers. Every insert is conditional on the conversation belonging to this owner, and (F4) on this request still
 * holding its idempotency claim, so a conversation deleted meanwhile, one that is not the owner's, or a request that was
 * superseded by a retry receives nothing. The request is marked completed in the same batch. Returns the stored ids and
 * sequence numbers, or null when nothing was stored.
 */
export async function appendExchange(db: Database, userId: string, exchange: Exchange, now: Date): Promise<StoredExchange | null> {
  const ts = now.toISOString();
  const userMessageId = crypto.randomUUID();
  const replyId = crypto.randomUUID();
  const conditions = ['EXISTS (SELECT 1 FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL)'];
  const params: (string | null)[] = [exchange.conversationId, userId];
  if (exchange.request) {
    conditions.push("EXISTS (SELECT 1 FROM exchange_requests WHERE id = ? AND user_id = ? AND claim = ? AND status = 'pending')");
    params.push(exchange.request.id, userId, exchange.request.claim);
  }
  const owned = { sql: conditions.join(' AND '), params };
  const nextSeq = '(SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = ?)';
  // F10.6 dual-write: each message (and a new conversation's title) is written with its encrypted copy.
  const sealer = await sealerFor(db, userId);
  const statements: SqlStatement[] = [];
  if (exchange.create) {
    const title = titleFrom(exchange.userMessage);
    statements.push({
      sql: 'INSERT INTO conversations (id, user_id, title, created_at, updated_at, title_ct) VALUES (?, ?, ?, ?, ?, ?)',
      params: [exchange.conversationId, userId, sealer.stored(title), ts, ts, await sealer.seal('conversations', 'title', { rowId: exchange.conversationId }, title)],
    });
  }
  statements.push(
    {
      sql: `INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at, seq, content_ct)
            SELECT ?, ?, ?, 'user', ?, '{}', ?, ${nextSeq}, ? WHERE ${owned.sql}`,
      params: [userMessageId, exchange.conversationId, userId, sealer.stored(exchange.userMessage), ts, exchange.conversationId, await sealer.seal('messages', 'content', { rowId: userMessageId }, exchange.userMessage), ...owned.params],
    },
    {
      sql: `INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at, seq, content_ct)
            SELECT ?, ?, ?, 'assistant', ?, ?, ?, ${nextSeq}, ? WHERE ${owned.sql}`,
      params: [replyId, exchange.conversationId, userId, sealer.stored(exchange.reply.content), JSON.stringify(exchange.reply.metadata), ts, exchange.conversationId, await sealer.seal('messages', 'content', { rowId: replyId }, exchange.reply.content), ...owned.params],
    },
    { sql: 'UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?', params: [ts, exchange.conversationId, userId] },
  );
  if (exchange.request) {
    statements.push({
      sql: `UPDATE exchange_requests SET status = 'completed', conversation_id = ?, user_message_id = ?, reply_message_id = ?, context = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND claim = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM messages WHERE id = ? AND user_id = ?)`,
      params: [exchange.conversationId, userMessageId, replyId, JSON.stringify(exchange.request.context), ts, exchange.request.id, userId, exchange.request.claim, replyId, userId],
    });
  }
  await db.batch(statements);
  const rows = await db.all<{ id: string; seq: number }>('SELECT id, seq FROM messages WHERE id IN (?, ?) AND user_id = ?', [userMessageId, replyId, userId]);
  const userRow = rows.find((r) => r.id === userMessageId);
  const replyRow = rows.find((r) => r.id === replyId);
  return userRow && replyRow ? { userMessageId, replyId, userSeq: userRow.seq, replySeq: replyRow.seq } : null;
}

/** Renames the owner's conversation (its activity order is unchanged). False when it is not the owner's (or absent). */
/**
 * Renames the owner's conversation. With `expectedTitle` (F7), only if the title is still the one the device showed
 * (null: untitled), in the same statement, so a rename made meanwhile on another device is never silently overwritten.
 * Returns 'renamed', 'stale' (exists, title changed) or 'not_found'.
 */
export async function renameConversation(db: Database, userId: string, id: string, title: string, expectedTitle?: string | null): Promise<'renamed' | 'stale' | 'not_found'> {
  // F10.12: while encrypted reads are on, the guard does not read the plaintext title: the DECRYPTED title is compared
  // with the expected one here, and the UPDATE is a compare-and-swap on the encrypted copy that was decrypted (every
  // title write stores a new copy, migration 0021), so a rename made in between still makes this one 'stale'.
  let guard = { sql: '', params: [] as (string | null)[] };
  if (expectedTitle !== undefined) {
    const reader = await readerFor(db, userId);
    if (reader.encrypted) {
      const raw = await db.first<{ id: string; title: string | null; title_ct: string | null }>('SELECT id, title, title_ct FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL', [id, userId]);
      if (!raw) return 'not_found';
      const current = await reader.openOne('conversations', { ...raw });
      if ((current?.title ?? null) !== expectedTitle) return 'stale';
      guard = { sql: ' AND title_ct IS ?', params: [raw.title_ct] };
    } else {
      guard = { sql: ' AND title IS ?', params: [expectedTitle] };
    }
  }
  const sealer = await sealerFor(db, userId);
  const titleCt = await sealer.seal('conversations', 'title', { rowId: id }, title);
  const { changes } = await db.run(`UPDATE conversations SET title = ?, title_ct = ? WHERE id = ? AND user_id = ? AND archived_at IS NULL${guard.sql}`, [sealer.stored(title), titleCt, id, userId, ...guard.params]);
  if (changes > 0) return 'renamed';
  if (expectedTitle === undefined) return 'not_found';
  const exists = await db.first('SELECT id FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL', [id, userId]);
  return exists ? 'stale' : 'not_found';
}

/** Deletes the owner's conversation and, by cascade, its messages. False when it is not the owner's (or absent). */
export async function deleteConversation(db: Database, userId: string, id: string, now: Date = new Date()): Promise<boolean> {
  // Section 12: only an existing conversation of this owner is journaled (intent, the deletion, committed).
  if (!(await db.first('SELECT id FROM conversations WHERE id = ? AND user_id = ?', [id, userId]))) return false;
  return journaledDeletion(db, { kind: 'conversation', recordId: id, ownerId: userId }, now, async () => {
    const { changes } = await db.run('DELETE FROM conversations WHERE id = ? AND user_id = ?', [id, userId]);
    return changes > 0;
  }, (done) => done);
}
