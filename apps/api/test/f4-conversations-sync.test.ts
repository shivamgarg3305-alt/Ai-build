// F4: permanent conversations and the synchronisation foundation. Synthetic data only; a fake provider records what
// would be sent (no provider is contacted).
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conversationsResponseSchema, errorResponseSchema, messagesDeltaResponseSchema, respondResponseSchema, type RespondResponse } from '@assistant/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { createSession } from '../src/auth/sessions';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { AI_ACTIVE_ENV, CSRF_HEADERS, MIGRATIONS_DIR, PASSWORD, client, createTestApp, fakeProvider, loginOwner, registerOwner, sessionTokenOf } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const START = Date.parse('2026-12-03T10:00:00.000Z');
const MIN = 60_000;
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const ok = async (res: Response): Promise<RespondResponse> => {
  expect(res.status).toBe(200);
  return respondResponseSchema.parse(await res.json());
};
const withLatency = (db: Database): Database => {
  const pause = () => new Promise((r) => setTimeout(r, Math.random() * 3));
  return {
    driver: db.driver,
    all: async (s, p) => (await pause(), db.all(s, p)),
    first: async (s, p) => (await pause(), db.first(s, p)),
    run: async (s, p) => (await pause(), db.run(s, p)),
    batch: async (st) => (await pause(), db.batch(st)),
    ping: () => db.ping(),
  };
};

async function setup(options: { db?: Database; handler?: Parameters<typeof fakeProvider>[0] } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const fake = fakeProvider(options.handler);
  const ctx = createTestApp({ env: AI_ACTIVE_ENV, provider: fake.provider, ...(options.db ? { migrate: false } : {}), overrides: { now: clock.now, ...(options.db ? { db: options.db } : {}) } });
  const db = options.db ?? ctx.db;
  const laptop = client(ctx.app, await registerOwner(ctx.app));
  const phone = client(ctx.app, await loginOwner(ctx.app)); // a second authorised device of the same owner
  const send = (device = laptop, message = 'Synthetic message', conversationId?: string, clientRequestId?: string) =>
    device('POST', '/assistant/respond', { message, ...(conversationId ? { conversationId } : {}), ...(clientRequestId ? { clientRequestId } : {}) });
  const list = async (device = laptop) => conversationsResponseSchema.parse(await (await device('GET', '/assistant/conversations')).json()).conversations;
  const delta = async (id: string, after = 0, device = laptop, limit?: number) =>
    messagesDeltaResponseSchema.parse(await (await device('GET', `/assistant/conversations/${id}/messages?after=${after}${limit ? `&limit=${limit}` : ''}`)).json());
  return { ...ctx, db, clock, laptop, phone, send, list, delta, requests: fake.requests };
}

describe('F4 conversations: create, list, switch, title', () => {
  it('creates a conversation with the first message, titles it, and lists conversations most recent first', async () => {
    const ctx = await setup();
    const a = await ok(await ctx.send(ctx.laptop, 'Plan the synthetic trip to the coast'));
    const b = await ok(await ctx.send(ctx.laptop, 'Review the synthetic budget'));
    expect(a.conversationId).not.toBe(b.conversationId);
    expect(a.seq).toEqual({ user: 1, reply: 2 });
    let list = await ctx.list();
    expect(list.map((c) => [c.id, c.title, c.messageCount, c.lastSeq])).toEqual([
      [b.conversationId, 'Review the synthetic budget', 2, 2],
      [a.conversationId, 'Plan the synthetic trip to the coast', 2, 2],
    ]);
    // Continuing (switching back to) the older conversation makes it the most recent.
    ctx.clock.advance(MIN);
    await ok(await ctx.send(ctx.laptop, 'Add a museum day', a.conversationId));
    list = await ctx.list();
    expect(list[0]).toMatchObject({ id: a.conversationId, messageCount: 4, lastSeq: 4 });
    // History stays per conversation: the model saw only conversation A.
    expect(ctx.requests.at(-1)!.messages.slice(1).map((m) => m.content)).toEqual(['Plan the synthetic trip to the coast', 'Understood, Sir.', 'Add a museum day']);
  });

  it('long first messages make a one-line title of at most 80 characters; the owner can rename it', async () => {
    const ctx = await setup();
    const a = await ok(await ctx.send(ctx.laptop, `A very long\nfirst message ${'x'.repeat(200)}`));
    const [c] = await ctx.list();
    expect(c!.title!.length).toBeLessThanOrEqual(80);
    expect(c!.title).not.toContain('\n');
    expect((await ctx.laptop('PATCH', `/assistant/conversations/${a.conversationId}`, { title: 'Coast trip' })).status).toBe(204);
    expect((await ctx.list())[0]!.title).toBe('Coast trip');
    for (const body of [{ title: '' }, { title: 'x'.repeat(81) }, { title: 'ok', userId: 'other' }]) {
      expect((await ctx.laptop('PATCH', `/assistant/conversations/${a.conversationId}`, body)).status).toBe(400);
    }
    expect(await ctx.db.all("SELECT metadata FROM audit_logs WHERE event = 'assistant.conversation_renamed' AND metadata LIKE '%Coast%'")).toEqual([]); // title text not audited
  });
});

describe('F4 ordering and synchronisation across devices', () => {
  it('assigns contiguous sequence numbers; another device pulls exactly what is new, page by page', async () => {
    const ctx = await setup();
    const first = await ok(await ctx.send(ctx.laptop, 'one'));
    const id = first.conversationId;
    for (const text of ['two', 'three']) await ok(await ctx.send(ctx.laptop, text, id));
    // The phone (another device, another session) sees the same conversation in the same order.
    const all = await ctx.delta(id, 0, ctx.phone);
    expect(all.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(all.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['one', 'two', 'three']);
    expect(all).toMatchObject({ lastSeq: 6, hasMore: false });
    // The phone writes; the laptop pulls only what is newer than its cursor.
    await ok(await ctx.send(ctx.phone, 'four, from the phone', id));
    const news = await ctx.delta(id, 6);
    expect(news.messages.map((m) => [m.seq, m.content])).toEqual([[7, 'four, from the phone'], [8, 'Understood, Sir.']]);
    // Paging and idempotence: the same cursor always returns the same page.
    const p1 = await ctx.delta(id, 0, ctx.laptop, 3);
    expect(p1).toMatchObject({ hasMore: true, lastSeq: 8 });
    expect(p1.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect((await ctx.delta(id, 3, ctx.laptop, 3)).messages.map((m) => m.seq)).toEqual([4, 5, 6]);
    expect(await ctx.delta(id, 0, ctx.laptop, 3)).toEqual(p1);
    expect((await ctx.delta(id, 8)).messages).toEqual([]);
  });

  it('concurrent sends from two devices to one conversation: contiguous, unique numbers, each reply right after its message', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const ctx = await setup({ db: withLatency(raw) });
    const id = (await ok(await ctx.send(ctx.laptop, 'start'))).conversationId;
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => ctx.send(i % 2 ? ctx.phone : ctx.laptop, `parallel ${i}`, id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const rows = await raw.all<{ seq: number; role: string; content: string }>('SELECT seq, role, content FROM messages WHERE conversation_id = ? ORDER BY seq', [id]);
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
    for (let i = 0; i < rows.length; i += 2) {
      expect(rows[i]!.role).toBe('user');
      expect(rows[i + 1]!.role).toBe('assistant');
    }
  });

  it('a conversation deleted on one device is gone for every device (404, no data)', async () => {
    const ctx = await setup();
    const id = (await ok(await ctx.send(ctx.laptop, 'temporary'))).conversationId;
    expect((await ctx.laptop('DELETE', `/assistant/conversations/${id}`)).status).toBe(204);
    const res = await ctx.phone('GET', `/assistant/conversations/${id}/messages?after=0`);
    expect(res.status).toBe(404);
    expect(await ctx.list(ctx.phone)).toEqual([]);
  });

  it('rejects malformed cursors', async () => {
    const ctx = await setup();
    const id = (await ok(await ctx.send())).conversationId;
    for (const q of ['after=-1', 'after=abc', 'limit=0', 'limit=201', 'after=1.5']) {
      expect((await ctx.laptop('GET', `/assistant/conversations/${id}/messages?${q}`)).status, q).toBe(400);
    }
  });
});

describe('F4 duplicate-safe retries', () => {
  it('a retry with the same request id returns the stored reply: one provider call, no duplicate messages', async () => {
    const ctx = await setup();
    const first = await ok(await ctx.send(ctx.laptop, 'Idempotent hello', undefined, 'req-0000000000000001'));
    const again = await ok(await ctx.send(ctx.laptop, 'Idempotent hello', undefined, 'req-0000000000000001'));
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, conversationId: first.conversationId, seq: first.seq, message: first.message });
    expect(again.trace.requestId).toBe(first.trace.requestId);
    expect(ctx.requests).toHaveLength(1);
    expect(await ctx.db.all('SELECT id FROM messages')).toHaveLength(2);
    expect(await ctx.db.all('SELECT id FROM ai_usage')).toHaveLength(1);
  });

  it('the same id from another device of the owner is also a replay; the request row holds no message text', async () => {
    const ctx = await setup();
    await ok(await ctx.send(ctx.laptop, 'Cross-device retry', undefined, 'req-0000000000000002'));
    expect((await ok(await ctx.send(ctx.phone, 'Cross-device retry', undefined, 'req-0000000000000002'))).replayed).toBe(true);
    const row = JSON.stringify(await ctx.db.all('SELECT * FROM exchange_requests'));
    expect(row).not.toContain('Cross-device retry');
    expect(row).not.toContain('Understood');
  });

  it('reusing a request id for different content is refused', async () => {
    const ctx = await setup();
    await ok(await ctx.send(ctx.laptop, 'Original', undefined, 'req-0000000000000003'));
    const res = await ctx.send(ctx.laptop, 'Something else', undefined, 'req-0000000000000003');
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('request_id_reused');
    expect(ctx.requests).toHaveLength(1);
  });

  it('five concurrent sends with one id: one provider call and one stored exchange; the rest replay or wait', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const ctx = await setup({ db: withLatency(raw), handler: async () => (await new Promise((r) => setTimeout(r, 20)), { text: 'Once, Sir.', model: 'm', finishReason: 'stop' }) });
    const results = await Promise.all(Array.from({ length: 5 }, () => ctx.send(ctx.laptop, 'Concurrent retry', undefined, 'req-0000000000000004')));
    const codes = await Promise.all(results.map(async (r) => (r.status === 200 ? 'ok' : (await errorOf(r)).code)));
    expect(codes.filter((c) => c === 'ok').length).toBeGreaterThanOrEqual(1);
    expect(codes.every((c) => c === 'ok' || c === 'request_in_progress')).toBe(true);
    expect(ctx.requests).toHaveLength(1);
    expect(await raw.all('SELECT id FROM messages')).toHaveLength(2);
  });

  it('a failed attempt can be retried with the same id, and then succeeds once', async () => {
    let n = 0;
    const ctx = await setup({ handler: () => { if (++n === 1) throw new Error('provider exploded'); return { text: 'Second time, Sir.', model: 'm', finishReason: 'stop' }; } });
    const failed = await ctx.send(ctx.laptop, 'Retry me', undefined, 'req-0000000000000005');
    expect(failed.status).toBe(502);
    expect(await ctx.db.first('SELECT status FROM exchange_requests')).toEqual({ status: 'failed' });
    expect(await ctx.db.all('SELECT id FROM messages')).toEqual([]); // a failed request stores nothing
    const retried = await ok(await ctx.send(ctx.laptop, 'Retry me', undefined, 'req-0000000000000005'));
    expect(retried.message.content).toBe('Second time, Sir.');
    expect(await ctx.db.all('SELECT id FROM messages')).toHaveLength(2);
  });

  it('an interrupted request (server stopped mid-answer) blocks retries while fresh, and is recovered once stale', async () => {
    const ctx = await setup();
    const owner = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
    const { requestHash } = await import('../src/assistant/exchange-requests');
    await ctx.db.run(
      "INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, status, claim, created_at, updated_at) VALUES ('stuck', ?, 'req-0000000000000006', ?, 'pending', 'dead-worker', ?, ?)",
      [owner, await requestHash(undefined, 'Interrupted'), new Date(START).toISOString(), new Date(START).toISOString()],
    );
    const blocked = await ctx.send(ctx.laptop, 'Interrupted', undefined, 'req-0000000000000006');
    expect(blocked.status).toBe(409);
    expect(await errorOf(blocked)).toMatchObject({ code: 'request_in_progress', details: { retryable: true } });
    ctx.clock.advance(10 * MIN); // past the stale limit
    const recovered = await ok(await ctx.send(ctx.laptop, 'Interrupted', undefined, 'req-0000000000000006'));
    expect(recovered.replayed).toBe(false);
    expect(await ctx.db.first("SELECT status, claim <> 'dead-worker' AS reclaimed FROM exchange_requests WHERE id = 'stuck'")).toEqual({ status: 'completed', reclaimed: 1 });
  });

  it('an old worker whose claim was taken over stores nothing', async () => {
    const ctx = await setup();
    const owner = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
    const { appendExchange } = await import('../src/assistant/conversations');
    const ts = new Date(START).toISOString();
    await ctx.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, status, claim, created_at, updated_at) VALUES ('r', ?, 'req-0000000000000007', ?, 'pending', 'new-claim', ?, ?)", [owner, 'a'.repeat(64), ts, ts]);
    const stored = await appendExchange(ctx.db, owner, { conversationId: crypto.randomUUID(), create: true, userMessage: 'late', reply: { content: 'late', metadata: {} }, request: { id: 'r', claim: 'old-claim', context: {} } }, new Date(START));
    expect(stored).toBeNull();
    expect(await ctx.db.all('SELECT id FROM messages')).toEqual([]);
  });
});

describe('F4 security boundaries', () => {
  it('another account and anonymous callers reach no conversation route; ids reveal nothing', async () => {
    const ctx = await setup();
    const id = (await ok(await ctx.send(ctx.laptop, 'Private synthetic note'))).conversationId;
    await ctx.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'o@example.test', 'O', 'x')");
    const { token } = await createSession(ctx.db, ctx.services.config.sessionKeys, 'other', ctx.services.config.session, ctx.clock.now(), { deviceLabel: 'O' });
    const other = client(ctx.app, token);
    for (const [m, p, b] of [['GET', '/assistant/conversations'], ['GET', `/assistant/conversations/${id}/messages`], ['PATCH', `/assistant/conversations/${id}`, { title: 'x' }]] as const) {
      expect((await other(m, p, b)).status, `${m} ${p}`).toBe(403);
      const anonymous = await ctx.app.request(`/api/v1${p}`, { method: m, headers: { ...CSRF_HEADERS, 'content-type': 'application/json' }, ...(b ? { body: JSON.stringify(b) } : {}) });
      expect(anonymous.status, `anonymous ${m} ${p}`).toBe(401);
    }
    // An unknown or malformed id is the same 404 as any missing conversation.
    for (const guess of [crypto.randomUUID(), 'x']) {
      expect((await ctx.laptop('GET', `/assistant/conversations/${guess}/messages`)).status).toBe(404);
      expect((await ctx.laptop('PATCH', `/assistant/conversations/${guess}`, { title: 'x' })).status).toBe(404);
    }
  });

  it('the store functions themselves never return another owner\'s messages (second layer under the route check)', async () => {
    const ctx = await setup();
    const id = (await ok(await ctx.send(ctx.laptop, 'Owner only'))).conversationId;
    const { messagesAfter, listConversations } = await import('../src/assistant/conversations');
    expect((await messagesAfter(ctx.db, 'someone-else', id, 0, 100)).messages).toEqual([]);
    expect(await listConversations(ctx.db, 'someone-else', 100)).toEqual([]);
  });

  it('rename needs CSRF; delete still needs a recent password proof', async () => {
    const ctx = await setup();
    const id = (await ok(await ctx.send())).conversationId;
    const token = ((await ctx.laptop('GET', '/auth/me')).headers, await loginOwner(ctx.app));
    const noCsrf = await ctx.app.request(`/api/v1/assistant/conversations/${id}`, { method: 'PATCH', headers: { cookie: `__Host-pappu_session=${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'x' }) });
    expect(noCsrf.status).toBe(403);
    ctx.clock.advance(11 * MIN);
    const stale = await ctx.laptop('DELETE', `/assistant/conversations/${id}`);
    expect((await errorOf(stale)).code).toBe('reauth_required');
    const reauth = await ctx.laptop('POST', '/auth/reauth', { password: PASSWORD });
    expect((await client(ctx.app, sessionTokenOf(reauth)!)('DELETE', `/assistant/conversations/${id}`)).status).toBe(204);
  });

  it('the database enforces the order: no skipped, repeated or rewritten sequence numbers', async () => {
    const ctx = await setup();
    const owner = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
    const id = (await ok(await ctx.send())).conversationId;
    const insert = (seq: number | null) => ctx.db.run("INSERT INTO messages (id, conversation_id, user_id, role, content, seq) VALUES (?, ?, ?, 'user', 'x', ?)", [crypto.randomUUID(), id, owner, seq]);
    await expect(insert(5)).rejects.toThrow(/sequence_conflict/); // skips 3-4
    await expect(insert(2)).rejects.toThrow(/sequence_conflict|UNIQUE/); // repeats
    await insert(3);
    await insert(null); // assigned by the database
    expect((await ctx.db.all<{ seq: number }>('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq', [id])).map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    await expect(ctx.db.run('UPDATE messages SET seq = 99 WHERE seq = 1 AND conversation_id = ?', [id])).rejects.toThrow(/sequence_immutable/);
    await expect(ctx.db.run("UPDATE exchange_requests SET status = 'pending'")).resolves.toBeDefined(); // no completed rows yet in this test
  });

  it('completed requests are final, and the audit chain and identity remain intact', async () => {
    const ctx = await setup();
    await ok(await ctx.send(ctx.laptop, 'Final', undefined, 'req-0000000000000008'));
    await expect(ctx.db.run("UPDATE exchange_requests SET status = 'pending'")).rejects.toThrow(/request_completed/);
    expect(await verifyAuditChain(ctx.db, ctx.services.config.auditKeys)).toMatchObject({ status: 'verified' });
    expect(ctx.requests[0]!.messages[0]!.content).toContain('I am EVIE');
  });
});

describe('F4 migration 0013 on an existing database', () => {
  it('numbers existing messages in their existing order, per conversation, without changing them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-0013-'));
    temps.push(dir);
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0013')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = SqliteDatabase.open(join(dir, 'legacy.db'));
    migrateSqlite(db, dir);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u', 'u@example.test', 'U', 'x')");
    await db.run("INSERT INTO conversations (id, user_id) VALUES ('c1', 'u'), ('c2', 'u')");
    const rows: [string, string, string][] = [['m1', 'c1', '2026-01-01T00:00:01.000Z'], ['m2', 'c2', '2026-01-01T00:00:02.000Z'], ['m3', 'c1', '2026-01-01T00:00:03.000Z'], ['m4', 'c1', '2026-01-01T00:00:03.000Z']];
    for (const [id, conv, at] of rows) await db.run("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, 'u', 'user', ?, ?)", [id, conv, `text ${id}`, at]);
    const before = await db.all('SELECT id, conversation_id, user_id, role, content, created_at FROM messages ORDER BY id');
    copyFileSync(join(MIGRATIONS_DIR, '0013_conversation_sync.sql'), join(dir, '0013_conversation_sync.sql'));
    expect(migrateSqlite(db, dir).applied).toEqual(['0013_conversation_sync.sql']);
    expect(await db.all('SELECT id, conversation_id, user_id, role, content, created_at FROM messages ORDER BY id')).toEqual(before);
    expect(await db.all('SELECT id, seq FROM messages ORDER BY conversation_id, seq')).toEqual([
      { id: 'm1', seq: 1 }, { id: 'm3', seq: 2 }, { id: 'm4', seq: 3 }, { id: 'm2', seq: 1 },
    ]);
    await db.close();
  });
});
