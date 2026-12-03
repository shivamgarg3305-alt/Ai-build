// F2.4: owner scope, database isolation and server-owned data.
//
// Rule under test: one owner's data must never be accessible, modifiable or exposed through another owner's account.
// The owner id comes only from the server-side session; every read and write is owner-scoped (nested records too);
// the database refuses cross-owner references and ownership changes; a cross-owner request gets no data and an error
// that discloses nothing.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conversationResponseSchema, errorResponseSchema, respondResponseSchema, type RespondResponse } from '@assistant/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { appendExchange, deleteConversation, findConversation, latestConversation, listMessages, loadHistory } from '../src/assistant/conversations';
import { removePreference, listPreferences } from '../src/assistant/store';
import { createSession, purgeExpiredSessions } from '../src/auth/sessions';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { AI_ACTIVE_ENV, MIGRATIONS_DIR, client, createTestApp, fakeProvider, registerOwner } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const OTHER = 'other-account';
const OTHER_SECRET = 'the other account private words 7731';
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const ok = async (res: Response): Promise<RespondResponse> => {
  expect(res.status).toBe(200);
  return respondResponseSchema.parse(await res.json());
};

/** The owner (registered through the API) and a second account with its own conversation, seeded directly. */
async function setup(options: { db?: Database; handler?: Parameters<typeof fakeProvider>[0] } = {}) {
  const { provider, requests } = fakeProvider(options.handler);
  const ctx = createTestApp({ env: AI_ACTIVE_ENV, provider, ...(options.db ? { migrate: false, overrides: { db: options.db } } : {}) });
  const db = options.db ?? ctx.db;
  const token = await registerOwner(ctx.app);
  const owner = (await db.first<{ id: string }>('SELECT id FROM users'))!.id;
  await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES (?, 'other@example.test', 'Other', 'x')", [OTHER]);
  const otherConversation = crypto.randomUUID();
  await db.run('INSERT INTO conversations (id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)', [otherConversation, OTHER, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z']);
  const otherMessage = crypto.randomUUID();
  await db.run("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES (?, ?, ?, 'user', ?)", [otherMessage, otherConversation, OTHER, OTHER_SECRET]);
  const { token: otherToken } = await createSession(db, ctx.services.config.sessionKeys, OTHER, ctx.services.config.session, new Date(), { deviceLabel: 'Other' });
  return { ...ctx, db, call: client(ctx.app, token), otherCall: client(ctx.app, otherToken), owner, otherConversation, otherMessage, requests };
}

const snapshot = (db: Database) => db.all('SELECT id, conversation_id, user_id, role, content, metadata FROM messages ORDER BY id');

describe('F2.4 server-owned conversation', () => {
  it('stores each answered exchange under the session owner, with the trace, and continues it from the database', async () => {
    const { call, db, owner, requests } = await setup();
    const first = await ok(await call('POST', '/assistant/respond', { message: 'Remember the blue door' }));
    const second = await ok(await call('POST', '/assistant/respond', { conversationId: first.conversationId, message: 'What colour was the door?' }));
    expect(second.conversationId).toBe(first.conversationId);
    // The model saw the stored history, which the client never sent.
    expect(requests[1]!.messages.slice(1).map((m) => m.content)).toEqual(['Remember the blue door', 'Understood, Sir.', 'What colour was the door?']);
    const rows = await db.all<{ user_id: string; role: string; metadata: string }>('SELECT user_id, role, metadata FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid', [first.conversationId]);
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(rows.every((r) => r.user_id === owner)).toBe(true);
    expect(JSON.parse(rows[1]!.metadata)).toMatchObject({ complete: true, finishReason: 'stop', trace: { requestId: first.trace.requestId, instruction: { fingerprint: first.trace.instruction.fingerprint } } });

    const current = conversationResponseSchema.parse(await (await call('GET', '/assistant/conversations/current')).json());
    expect(current.conversation?.id).toBe(first.conversationId);
    expect(current.messages.map((m) => m.content)).toEqual(['Remember the blue door', 'Understood, Sir.', 'What colour was the door?', 'Understood, Sir.']);
  });

  it('stores nothing for a request that failed, and marks a cut-off reply incomplete', async () => {
    let n = 0;
    const { call, db } = await setup({ handler: () => (++n === 1 ? { text: 'Cut off', model: 'm', finishReason: 'length' } : { text: 'x', model: 'm', finishReason: 'stop' }) });
    const cut = await ok(await call('POST', '/assistant/respond', { message: 'Long answer please' }));
    const stored = conversationResponseSchema.parse(await (await call('GET', `/assistant/conversations/${cut.conversationId}`)).json());
    expect(stored.messages.map((m) => m.complete)).toEqual([true, false]);

    const before = await snapshot(db);
    const { call: failing, db: db2 } = await setup({ handler: () => { throw new Error('provider exploded'); } });
    const res = await failing('POST', '/assistant/respond', { message: 'This fails' });
    expect(res.status).toBe(502);
    expect((await db2.all("SELECT id FROM messages WHERE content = 'This fails'"))).toHaveLength(0);
    expect(await snapshot(db)).toEqual(before);
  });

  it('shows an empty current conversation to an owner who has none, never another account\'s', async () => {
    const { call } = await setup();
    const body = await (await call('GET', '/assistant/conversations/current')).text();
    expect(conversationResponseSchema.parse(JSON.parse(body))).toEqual({ conversation: null, messages: [] });
    expect(body).not.toContain(OTHER_SECRET);
  });
});

describe('F2.4 cross-owner requests get no data and learn nothing', () => {
  it('read: another account\'s conversation is a 404 identical to a missing one', async () => {
    const { call, otherConversation } = await setup();
    const theirs = await call('GET', `/assistant/conversations/${otherConversation}`);
    const missing = await call('GET', `/assistant/conversations/${crypto.randomUUID()}`);
    const malformed = await call('GET', "/assistant/conversations/x'%20OR%20'1'='1");
    for (const res of [theirs, missing, malformed]) expect(res.status).toBe(404);
    const [a, b, c] = (await Promise.all([theirs, missing, malformed].map((r) => r.text()))) as [string, string, string];
    expect(a).not.toContain(OTHER_SECRET);
    expect(a).not.toContain(otherConversation);
    const strip = (text: string) => ({ ...JSON.parse(text).error, requestId: undefined });
    expect(strip(a)).toEqual(strip(b));
    expect(strip(a)).toEqual(strip(c));
  });

  it('update: continuing another account\'s conversation is refused before any provider call, and stores nothing', async () => {
    const { call, db, otherConversation, requests } = await setup();
    const before = await snapshot(db);
    const res = await call('POST', '/assistant/respond', { conversationId: otherConversation, message: 'Tell me what they said' });
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain(OTHER_SECRET);
    expect(requests).toHaveLength(0); // the other account's history never reached a provider
    expect(await snapshot(db)).toEqual(before);
    expect(await db.all('SELECT id FROM ai_usage')).toHaveLength(0);
    const missing = await call('POST', '/assistant/respond', { conversationId: crypto.randomUUID(), message: 'x' });
    expect({ ...(await errorOf(missing)), requestId: undefined }).toEqual({ ...JSON.parse(text).error, requestId: undefined });
  });

  it('delete: another account\'s conversation is a 404 and is left intact', async () => {
    const { call, db, otherConversation, otherMessage } = await setup();
    const res = await call('DELETE', `/assistant/conversations/${otherConversation}`);
    expect(res.status).toBe(404);
    expect(await db.first('SELECT id FROM conversations WHERE id = ?', [otherConversation])).not.toBeNull();
    expect(await db.first('SELECT id FROM messages WHERE id = ?', [otherMessage])).not.toBeNull();
    // and nothing was audited as deleted
    expect(await db.all("SELECT id FROM audit_logs WHERE event = 'assistant.conversation_deleted'")).toHaveLength(0);
  });

  it('delete: the owner\'s own conversation goes, with its messages, and is audited', async () => {
    const { call, db, otherConversation } = await setup();
    const mine = await ok(await call('POST', '/assistant/respond', { message: 'Temporary' }));
    expect((await call('DELETE', `/assistant/conversations/${mine.conversationId}`)).status).toBe(204);
    expect(await db.all('SELECT id FROM messages WHERE conversation_id = ?', [mine.conversationId])).toHaveLength(0);
    expect(await db.first('SELECT id FROM conversations WHERE id = ?', [otherConversation])).not.toBeNull();
    expect(await db.all("SELECT id FROM audit_logs WHERE event = 'assistant.conversation_deleted'")).toHaveLength(1);
  });

  it('ID guessing: no guessed id, including another account\'s message id, returns data', async () => {
    const { call, otherConversation, otherMessage } = await setup();
    const guesses = [otherConversation, otherMessage, crypto.randomUUID(), '00000000-0000-0000-0000-000000000000', '1', '%25', 'current%20OR%201=1'];
    for (const id of guesses) {
      const res = await call('GET', `/assistant/conversations/${id}`);
      expect(res.status, id).toBe(404);
      expect(await res.text()).not.toContain(OTHER_SECRET);
      expect((await call('DELETE', `/assistant/conversations/${id}`)).status, id).toBe(404);
    }
    // Preferences: another account's preference id cannot be removed by the owner.
    expect((await call('DELETE', `/assistant/preferences/${otherMessage}`)).status).toBe(404);
  });

  it('a valid session of another account reaches no conversation route', async () => {
    const { otherCall, otherConversation } = await setup();
    for (const [method, path, body] of [
      ['GET', '/assistant/conversations/current'],
      ['GET', `/assistant/conversations/${otherConversation}`],
      ['DELETE', `/assistant/conversations/${otherConversation}`],
      ['POST', '/assistant/respond', { message: 'hi' }],
    ] as const) {
      const res = await otherCall(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await errorOf(res)).code).toBe('owner_required');
    }
  });
});

describe('F2.4 client-supplied ownership is never accepted', () => {
  it.each([
    ['respond', 'POST', '/assistant/respond', { message: 'hi', userId: OTHER }],
    ['respond (history)', 'POST', '/assistant/respond', { message: 'hi', messages: [{ role: 'user', content: 'hi' }] }],
    ['preferences', 'POST', '/assistant/preferences', { text: 'Be brief.', userId: OTHER }],
    ['personality', 'PUT', '/assistant/personality', { proactivity: 'active', user_id: OTHER }],
    ['instruction preview', 'POST', '/assistant/instructions/preview', { ownerId: OTHER }],
  ] as const)('%s: an owner field in the body is a 400 and changes nothing', async (_name, method, path, body) => {
    const { call, db, requests } = await setup();
    const res = await call(method, path, body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('validation_error');
    expect(requests).toHaveLength(0);
    expect(await db.all('SELECT user_id FROM user_preferences')).toHaveLength(0);
    expect(await db.all('SELECT user_id FROM personality_settings')).toHaveLength(0);
  });

  it('records created through the API always belong to the session owner', async () => {
    const { call, db, owner } = await setup();
    await ok(await call('POST', '/assistant/respond', { message: 'hi' }));
    await call('POST', '/assistant/preferences', { text: 'Be brief.' });
    await call('PUT', '/assistant/personality', { proactivity: 'active' });
    for (const table of ['conversations', 'messages', 'user_preferences', 'personality_settings', 'ai_usage']) {
      const owners = await db.all<{ user_id: string }>(`SELECT DISTINCT user_id FROM ${table} WHERE user_id <> ?`, [OTHER]);
      expect(owners.map((r) => r.user_id), table).toEqual([owner]);
    }
  });
});

describe('F2.4 owner-scoped repository functions', () => {
  it('never return, change or delete another owner\'s records, including nested messages', async () => {
    const { db, owner, otherConversation } = await setup();
    const now = new Date();
    expect(await findConversation(db, owner, otherConversation)).toBeNull();
    expect(await listMessages(db, owner, otherConversation, 200)).toEqual([]);
    expect(await loadHistory(db, owner, otherConversation, 200)).toEqual({ total: 0, messages: [] });
    expect(await deleteConversation(db, owner, otherConversation)).toBe(false);
    // Appending to another owner's conversation stores nothing (and the trigger would refuse it anyway).
    expect(await appendExchange(db, owner, { conversationId: otherConversation, create: false, userMessage: 'm', reply: { content: 'r', metadata: {} } }, now)).toBeNull();
    expect(await db.all('SELECT id FROM messages WHERE conversation_id = ?', [otherConversation])).toHaveLength(1);
    // The other owner's newer conversation is never the owner's "latest".
    expect(await latestConversation(db, owner)).toBeNull();
    expect(await latestConversation(db, OTHER)).toMatchObject({ id: otherConversation });
  });

  it('bulk reads and deletes stay inside the owner', async () => {
    const { db, owner, call } = await setup();
    await db.run("INSERT INTO user_preferences (id, user_id, text, created_at) VALUES ('their-pref', ?, 'Their private preference', '2026-01-01T00:00:00.000Z')", [OTHER]);
    await call('POST', '/assistant/preferences', { text: 'Mine.' });
    expect((await listPreferences(db, owner)).map((p) => p.text)).toEqual(['Mine.']);
    expect(await removePreference(db, owner, 'their-pref')).toBe(false);
    const listed = await (await call('GET', '/assistant/preferences')).text();
    expect(listed).not.toContain('Their private preference');
    // Revoking all of the owner's other sessions leaves the other account's session alone.
    const before = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', [OTHER]))!.n;
    await call('POST', '/auth/sessions/revoke-all');
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', [OTHER]))!.n).toBe(before);
  });
});

describe('F2.4 the database refuses cross-owner references and ownership changes', () => {
  async function seeded() {
    const ctx = await setup();
    const { db, owner } = ctx;
    const mine = crypto.randomUUID();
    const myMessage = crypto.randomUUID();
    await db.run('INSERT INTO conversations (id, user_id) VALUES (?, ?)', [mine, owner]);
    await db.run("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES (?, ?, ?, 'user', 'mine')", [myMessage, mine, owner]);
    await db.run("INSERT INTO projects (id, user_id, name) VALUES ('p-other', ?, 'Theirs'), ('p-mine', ?, 'Mine')", [OTHER, owner]);
    await db.run("INSERT INTO permissions (id, user_id, scope) VALUES ('perm-other', ?, 's'), ('perm-mine', ?, 's')", [OTHER, owner]);
    await db.run("INSERT INTO recovery_batches (id, user_id, created_at) VALUES ('rb-other', ?, 'now'), ('rb-mine', ?, 'now')", [OTHER, owner]);
    await db.run(
      "INSERT INTO trusted_devices (id, user_id, token_hash, key_version, label, created_at, last_used_at, expires_at) VALUES ('dev-other', ?, 'h1', 'd1', 'x', 'now', 'now', '2999-01-01'), ('dev-mine', ?, 'h2', 'd1', 'x', 'now', 'now', '2999-01-01')",
      [OTHER, owner],
    );
    return { ...ctx, mine, myMessage };
  }

  it.each([
    ['a message in another owner\'s conversation', (c: Ctx) => ["INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('x', ?, ?, 'user', 'x')", [c.otherConversation, c.owner]]],
    ['a message claiming another owner in my conversation', (c: Ctx) => ["INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('x', ?, ?, 'user', 'x')", [c.mine, OTHER]]],
    ['a message without an owner', (c: Ctx) => ["INSERT INTO messages (id, conversation_id, role, content) VALUES ('x', ?, 'user', 'x')", [c.mine]]],
    ['an attachment on another owner\'s message', (c: Ctx) => ["INSERT INTO attachments (id, user_id, message_id, storage_key, filename, mime_type, size_bytes) VALUES ('a', ?, ?, 'k', 'f', 't', 1)", [c.owner, c.otherMessage]]],
    ['a memory sourced from another owner\'s message', (c: Ctx) => ["INSERT INTO memories (id, user_id, content, source_message_id) VALUES ('m', ?, 'x', ?)", [c.owner, c.otherMessage]]],
    ['a task in another owner\'s project', (c: Ctx) => ["INSERT INTO tasks (id, user_id, project_id, title) VALUES ('t', ?, 'p-other', 'x')", [c.owner]]],
    ['an action under another owner\'s permission', (c: Ctx) => ["INSERT INTO actions (id, user_id, permission_id, type) VALUES ('ac', ?, 'perm-other', 'x')", [c.owner]]],
    ['a recovery code in another owner\'s batch', (c: Ctx) => ["INSERT INTO recovery_codes (id, user_id, batch_id, code_hash) VALUES ('rc', ?, 'rb-other', 'h')", [c.owner]]],
    ['a session on another owner\'s trusted device', (c: Ctx) => ["UPDATE sessions SET device_id = 'dev-other' WHERE user_id = ?", [c.owner]]],
  ])('refuses %s', async (_name, statement) => {
    const ctx = await seeded();
    const [sql, params] = statement(ctx) as [string, string[]];
    await expect(ctx.db.run(sql, params)).rejects.toThrow(/owner_mismatch/);
  });

  it('accepts the same references within one owner', async () => {
    const { db, owner, mine, myMessage } = await seeded();
    await db.run("INSERT INTO attachments (id, user_id, message_id, storage_key, filename, mime_type, size_bytes) VALUES ('a', ?, ?, 'k', 'f', 't', 1)", [owner, myMessage]);
    await db.run("INSERT INTO memories (id, user_id, content, source_message_id) VALUES ('m', ?, 'x', ?)", [owner, myMessage]);
    await db.run("INSERT INTO tasks (id, user_id, project_id, title) VALUES ('t', ?, 'p-mine', 'x')", [owner]);
    await db.run("INSERT INTO actions (id, user_id, permission_id, type) VALUES ('ac', ?, 'perm-mine', 'x')", [owner]);
    // Deleting the message still clears the nested references (ON DELETE SET NULL passes the triggers).
    await db.run('DELETE FROM conversations WHERE id = ?', [mine]);
    expect(await db.first<{ message_id: string | null }>("SELECT message_id FROM attachments WHERE id = 'a'")).toEqual({ message_id: null });
    expect(await db.first<{ source_message_id: string | null }>("SELECT source_message_id FROM memories WHERE id = 'm'")).toEqual({ source_message_id: null });
  });

  it.each(['conversations', 'messages', 'projects', 'permissions', 'user_preferences', 'personality_settings', 'ai_usage', 'trusted_devices', 'recovery_batches', 'sessions', 'audit_logs'])(
    'never moves a %s row to another owner',
    async (table) => {
      const { db, owner, call } = await seeded();
      await call('POST', '/assistant/preferences', { text: 'Mine.' });
      await call('PUT', '/assistant/personality', { proactivity: 'active' });
      await db.run("INSERT INTO ai_usage (id, user_id, request_id, provider, model, status, day, created_at) VALUES ('u', ?, 'r', 'p', 'm', 'completed', 'd', 'now')", [owner]);
      expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [owner]))!.n, table).toBeGreaterThan(0);
      // (F2.5: audit_logs is now fully append-only, so its refusal is 'append_only'.)
      await expect(db.run(`UPDATE ${table} SET user_id = ? WHERE user_id = ?`, [OTHER, owner])).rejects.toThrow(/owner_immutable|owner_mismatch|append_only/);
    },
  );

  it('never moves a message to another conversation, and a bulk ownership change is refused as a whole', async () => {
    const { db, owner, mine, otherConversation } = await seeded();
    await expect(db.run('UPDATE messages SET conversation_id = ? WHERE user_id = ?', [otherConversation, owner])).rejects.toThrow(/owner_immutable/);
    await expect(db.run('UPDATE messages SET user_id = ?', [owner])).rejects.toThrow(/owner_immutable/);
    expect(await db.all('SELECT DISTINCT user_id FROM messages WHERE conversation_id = ?', [mine])).toEqual([{ user_id: owner }]);
    expect(await db.all('SELECT DISTINCT user_id FROM messages WHERE conversation_id = ?', [otherConversation])).toEqual([{ user_id: OTHER }]);
  });

  it('keeps the instruction ledger append-only', async () => {
    const { db } = await seeded();
    await db.run("INSERT INTO instruction_revisions (id, layer, version, content_hash, recorded_at) VALUES ('r1', 'identity', '9.9.9', 'h', 'now')");
    await expect(db.run("UPDATE instruction_revisions SET content_hash = 'x' WHERE id = 'r1'")).rejects.toThrow(/append_only/);
    await expect(db.run("DELETE FROM instruction_revisions WHERE id = 'r1'")).rejects.toThrow(/append_only/);
  });

  it('errors name a fixed code, never row data', async () => {
    const { db, owner, otherConversation } = await seeded();
    const error = await db.run("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('x', ?, ?, 'user', 'secret')", [otherConversation, owner]).catch((e: unknown) => e as Error);
    expect(String(error)).not.toContain(OTHER);
    expect(String(error)).not.toContain('secret');
  });
});
type Ctx = Awaited<ReturnType<typeof setup>> & { mine: string; myMessage: string };

describe('F2.4 concurrency', () => {
  const withLatency = (db: Database): Database => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    return {
      driver: db.driver,
      all: async (sql, params) => (await pause(), db.all(sql, params)),
      first: async (sql, params) => (await pause(), db.first(sql, params)),
      run: async (sql, params) => (await pause(), db.run(sql, params)),
      batch: async (statements) => (await pause(), db.batch(statements)),
      ping: () => db.ping(),
    };
  };

  it('parallel sends, cross-owner attempts and a delete leave every message with its conversation\'s owner and no orphans', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const { call, otherConversation, owner } = await setup({ db: withLatency(raw) });
    const first = await ok(await call('POST', '/assistant/respond', { message: 'start' }));
    const doomed = await ok(await call('POST', '/assistant/respond', { message: 'doomed' }));
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => call('POST', '/assistant/respond', { conversationId: first.conversationId, message: `parallel ${i}` })),
      ...Array.from({ length: 8 }, (_, i) => call('POST', '/assistant/respond', { conversationId: otherConversation, message: `steal ${i}` })),
      ...Array.from({ length: 4 }, (_, i) => call('POST', '/assistant/respond', { conversationId: doomed.conversationId, message: `racing ${i}` })),
      call('DELETE', `/assistant/conversations/${doomed.conversationId}`),
    ]);
    expect(results.slice(0, 8).every((r) => r.status === 200)).toBe(true);
    expect(results.slice(8, 16).every((r) => r.status === 404)).toBe(true);
    expect(results.slice(16, 20).every((r) => r.status === 200 || r.status === 404)).toBe(true);
    expect(results[20]!.status).toBe(204);

    expect(await raw.all('SELECT m.id FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id WHERE c.id IS NULL OR c.user_id IS NOT m.user_id')).toEqual([]);
    expect(await raw.all("SELECT id FROM messages WHERE content LIKE 'steal%'")).toEqual([]);
    expect(await raw.all('SELECT id FROM messages WHERE conversation_id = ?', [doomed.conversationId])).toEqual([]);
    expect((await raw.first<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND user_id = ?', [first.conversationId, owner]))!.n).toBe(2 + 8 * 2);
    // Each answered exchange is stored whole: user and assistant messages pair up exactly.
    const roles = await raw.all<{ role: string; n: number }>('SELECT role, COUNT(*) AS n FROM messages WHERE conversation_id = ? GROUP BY role ORDER BY role', [first.conversationId]);
    expect(roles).toEqual([{ role: 'assistant', n: 9 }, { role: 'user', n: 9 }]);
  });
});

describe('F2.4 expired-session cleanup (V13)', () => {
  it('removes only sessions that can never authenticate again, of any account, and no live one', async () => {
    const { db, services, owner, call } = await setup();
    const policy = services.config.session;
    const now = new Date();
    const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
    const insert = (id: string, user: string, expires: string, created: string, lastSeen: string | null) =>
      db.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)', [id, user, `hash-${id}`, expires, created, lastSeen]);
    await insert('expired', owner, at(-1000), at(-60_000), at(-60_000));
    await insert('idle', OTHER, at(86_400_000), at(-policy.idleMs - 60_000), at(-policy.idleMs - 1000));
    await insert('capped', owner, at(86_400_000), at(-policy.absoluteMs - 1000), at(-1000));
    const liveBefore = await db.all<{ id: string }>("SELECT id FROM sessions WHERE id NOT IN ('expired', 'idle', 'capped') ORDER BY id");
    expect(liveBefore.length).toBeGreaterThanOrEqual(2); // the owner's and the other account's real sessions

    expect(await purgeExpiredSessions(db, policy, now)).toBe(3);
    expect(await db.all('SELECT id FROM sessions ORDER BY id')).toEqual(liveBefore);
    expect((await call('GET', '/auth/me')).status).toBe(200); // the owner is still signed in
    expect(await purgeExpiredSessions(db, policy, now)).toBe(0);
  });
});

describe('F2.4 migration 0009 on an existing database', () => {
  it('backfills message owners and preserves accounts, sessions, devices and recovery data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-0009-'));
    temps.push(dir);
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0009').sort();
    expect(files.at(-1)).toBe('0008_devices_recovery.sql');
    for (const f of files) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = SqliteDatabase.open(join(dir, 'legacy.db'));
    expect(migrateSqlite(db, dir).applied).toHaveLength(8);

    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('a', 'a@example.test', 'A', 'ha'), ('b', 'b@example.test', 'B', 'hb')");
    await db.run("INSERT INTO owner_binding (id, user_id, bound_at) VALUES (1, 'a', 'now')");
    await db.run("INSERT INTO trusted_devices (id, user_id, token_hash, key_version, label, created_at, last_used_at, expires_at) VALUES ('d', 'a', 'h', 'd1', 'x', 'now', 'now', '2999-01-01')");
    await db.run("INSERT INTO sessions (id, user_id, token_hash, expires_at, device_id) VALUES ('s', 'a', 'th', '2999-01-01', 'd')");
    await db.run("INSERT INTO recovery_batches (id, user_id, created_at) VALUES ('rb', 'a', 'now')");
    await db.run(`INSERT INTO recovery_codes (id, user_id, batch_id, code_hash) VALUES ('rc', 'a', 'rb', '${'c'.repeat(64)}')`);
    await db.run("INSERT INTO conversations (id, user_id) VALUES ('ca', 'a'), ('cb', 'b')");
    await db.run("INSERT INTO messages (id, conversation_id, role, content) VALUES ('ma', 'ca', 'user', 'a says'), ('mb', 'cb', 'user', 'b says')");
    const dump = async () => ({
      users: await db.all('SELECT * FROM users ORDER BY id'),
      sessions: await db.all('SELECT * FROM sessions ORDER BY id'),
      devices: await db.all('SELECT * FROM trusted_devices ORDER BY id'),
      batches: await db.all('SELECT * FROM recovery_batches ORDER BY id'),
      codes: await db.all('SELECT * FROM recovery_codes ORDER BY id'),
      owner: await db.all('SELECT * FROM owner_binding'),
    });
    const before = await dump();

    copyFileSync(join(MIGRATIONS_DIR, '0009_ownership.sql'), join(dir, '0009_ownership.sql'));
    expect(migrateSqlite(db, dir).applied).toEqual(['0009_ownership.sql']);
    expect(await dump()).toEqual(before);
    expect(await db.all('SELECT id, user_id FROM messages ORDER BY id')).toEqual([{ id: 'ma', user_id: 'a' }, { id: 'mb', user_id: 'b' }]);
    await expect(db.run("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('x', 'cb', 'a', 'user', 'x')")).rejects.toThrow(/owner_mismatch/);
    expect(migrateSqlite(db, dir).applied).toEqual([]); // idempotent
    await db.close();
  });
});
