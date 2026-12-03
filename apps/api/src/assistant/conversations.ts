// Server-owned conversations (F2.4).
//
// Every function takes the owner's user id from the server-side session and scopes EVERY statement by it, including
// nested records (messages carry their own user_id and are matched on both the conversation and the owner). A
// conversation that does not exist and one that belongs to another owner are indistinguishable to the caller: both
// read as null / false, and the routes turn both into the same 404 with no data. Migration 0009 is the second layer:
// its triggers refuse a message whose owner differs from its conversation's, and any change of ownership.
import type { StoredMessage } from '@assistant/shared';
import type { Database, SqlStatement } from '../db/types';

export interface ConversationRow {
  id: string;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

const CONVERSATION_COLUMNS = 'id, created_at AS createdAt, updated_at AS updatedAt';

/** The owner's conversation with this id, or null (also when it belongs to someone else). */
export async function findConversation(db: Database, userId: string, id: string): Promise<ConversationRow | null> {
  return db.first<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL`,
    [id, userId],
  );
}

/** The owner's most recently active conversation, or null. */
export async function latestConversation(db: Database, userId: string): Promise<ConversationRow | null> {
  return db.first<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE user_id = ? AND archived_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    [userId],
  );
}

/**
 * The last `limit` user/assistant messages of the owner's conversation, oldest first, and how many exist in total
 * (so the caller can say honestly how many were left out).
 */
export async function loadHistory(db: Database, userId: string, conversationId: string, limit: number): Promise<{ total: number; messages: HistoryMessage[] }> {
  const where = "conversation_id = ? AND user_id = ? AND role IN ('user', 'assistant')";
  const total = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`, [conversationId, userId]))?.n ?? 0;
  const rows = await db.all<HistoryMessage>(
    `SELECT role, content FROM messages WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    [conversationId, userId, limit],
  );
  return { total, messages: rows.reverse() };
}

/** Every user/assistant message of the owner's conversation, oldest first, as the owner sees them. */
export async function listMessages(db: Database, userId: string, conversationId: string, limit: number): Promise<StoredMessage[]> {
  const rows = await db.all<{ id: string; role: 'user' | 'assistant'; content: string; createdAt: string; metadata: string }>(
    `SELECT id, role, content, created_at AS createdAt, metadata FROM messages
     WHERE conversation_id = ? AND user_id = ? AND role IN ('user', 'assistant')
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    [conversationId, userId, limit],
  );
  return rows.reverse().map(({ metadata, ...m }) => ({ ...m, complete: completeOf(metadata) }));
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
}

/**
 * Stores one answered exchange (the owner's message and the reply) in ONE atomic batch. Every insert is conditional on
 * the conversation belonging to this owner, so a conversation deleted meanwhile, or one that is not the owner's,
 * receives nothing. Returns the stored ids, or null when nothing was stored.
 */
export async function appendExchange(db: Database, userId: string, exchange: Exchange, now: Date): Promise<{ userMessageId: string; replyId: string } | null> {
  const ts = now.toISOString();
  const userMessageId = crypto.randomUUID();
  const replyId = crypto.randomUUID();
  const owned = { sql: 'EXISTS (SELECT 1 FROM conversations WHERE id = ? AND user_id = ? AND archived_at IS NULL)', params: [exchange.conversationId, userId] };
  const statements: SqlStatement[] = [];
  if (exchange.create) {
    statements.push({ sql: 'INSERT INTO conversations (id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)', params: [exchange.conversationId, userId, ts, ts] });
  }
  statements.push(
    {
      sql: `INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at)
            SELECT ?, ?, ?, 'user', ?, '{}', ? WHERE ${owned.sql}`,
      params: [userMessageId, exchange.conversationId, userId, exchange.userMessage, ts, ...owned.params],
    },
    {
      sql: `INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at)
            SELECT ?, ?, ?, 'assistant', ?, ?, ? WHERE ${owned.sql}`,
      params: [replyId, exchange.conversationId, userId, exchange.reply.content, JSON.stringify(exchange.reply.metadata), ts, ...owned.params],
    },
    { sql: 'UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?', params: [ts, exchange.conversationId, userId] },
  );
  await db.batch(statements);
  const stored = await db.first<{ id: string }>('SELECT id FROM messages WHERE id = ? AND user_id = ?', [replyId, userId]);
  return stored ? { userMessageId, replyId } : null;
}

/** Deletes the owner's conversation and, by cascade, its messages. False when it is not the owner's (or absent). */
export async function deleteConversation(db: Database, userId: string, id: string): Promise<boolean> {
  const { changes } = await db.run('DELETE FROM conversations WHERE id = ? AND user_id = ?', [id, userId]);
  return changes > 0;
}
