// F10.12 Stage C preparation, part 1: after encryption commitment every application write stores NO plaintext (only the
// encrypted copy and keyed hashes). Synthetic data and synthetic keys; commitment happens ONLY in these throwaway test
// databases. Before commitment, nothing changes (the whole existing suite runs that way).
import { actionResponseSchema, operatorPrepareResponseSchema, type ActionInfo } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange, renameConversation } from '../src/assistant/conversations';
import { claimRequest, requestHash, requestInput } from '../src/assistant/exchange-requests';
import { addPreference, savePersonalitySettings } from '../src/assistant/store';
import { verifyAuditChain } from '../src/auth/audit';
import { issueDevice } from '../src/auth/devices';
import { createSession, rotateSession } from '../src/auth/sessions';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { FIELD_REGISTRY, readEncryptedField, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, type KeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { addVersion, createEntity, createLink, correctLink, deleteEntity } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory, setStatus, type VaultContext } from '../src/memory/vault';
import { setPreferences } from '../src/notifications/service';
import { client, createTestApp, PASSWORD, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit } from './commitment-fixture';

const START = Date.parse('2026-12-09T12:00:00.000Z');
const STALE = 5 * 60_000;
const DERIVED: [string, string][] = [['memories', 'search_text'], ['life_entities', 'search_text'], ['integration_records', 'content_hash'], ['action_requests', 'payload_hash'], ['action_approvals', 'payload_hash'], ['exchange_requests', 'request_hash']];
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.12 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

/** Encrypted, verified; `commit`: committed with synthetic evidence (TEST DATABASE ONLY; test/commitment-fixture.ts). */
async function setup(options: { commit: boolean }) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, env: { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const keys: KeyHierarchy = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [await importServerWrappingKey('w1', secret)] }, generateRecoveryKey());
  const bctx = { db: app.db, auditKeys, userId, now: clock.now() };
  await startBackfill(bctx, keys);
  await runBackfill(bctx, keys);
  expect((await verifyBackfill(bctx, keys)).ok).toBe(true);
  // The rows that exist now (written before commitment) are not under test; everything after them is.
  const marks = new Map<string, number>();
  for (const table of new Set([...FIELD_REGISTRY.map((f) => f.table), ...DERIVED.map(([x]) => x)])) marks.set(table, (await app.db.first<{ m: number | null }>(`SELECT MAX(rowid) AS m FROM ${table}`))?.m ?? 0);
  // (Part 2: a commitment row alone now fails closed; the synthetic commitment carries its journal marker and audit record.)
  if (options.commit) await syntheticCommit(app.db, auditKeys, clock.now());
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const vctx = (): VaultContext => ({ db: app.db, auditKeys, userId, now: clock.now() });
  return { ...app, clock, userId, keys, marks, json, vctx };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Every application write path that stores an encrypted or derived value, through the real code. */
async function everyWritePath(s: S) {
  const ctx = s.vctx();
  const conv = crypto.randomUUID();
  await appendExchange(s.db, s.userId, { conversationId: conv, create: true, userMessage: 'Synthetic question', reply: { content: 'Synthetic answer', metadata: {} } } as never, s.clock.now());
  expect(await renameConversation(s.db, s.userId, conv, 'Synthetic renamed')).toBe('renamed');
  expect(await renameConversation(s.db, s.userId, conv, 'Synthetic renamed again', 'Synthetic renamed')).toBe('renamed');
  await addPreference(s.db, s.userId, 'Synthetic preference', s.clock.now());
  const personality = (await s.json('GET', '/assistant/personality')).body as { settings: Record<string, unknown> };
  await savePersonalitySettings(s.db, s.userId, { ...personality.settings, proactivity: 'reserved' } as never, s.clock.now());
  const prefs = (await s.json('GET', '/notifications/preferences')).body as { preferences: object };
  await setPreferences(s.db, s.services.config.auditKeys, s.userId, { ...prefs.preferences, quietHours: { start: '22:00', end: '07:00', timeZone: 'UTC' } } as never, s.clock.now());
  const session = await createSession(s.db, s.services.config.sessionKeys, s.userId, s.services.config.session, s.clock.now(), { deviceLabel: 'Synthetic device label' });
  expect(await rotateSession(s.db, s.services.config.sessionKeys, { sessionId: session.sessionId, userId: s.userId }, s.clock.now())).not.toBeNull();
  await issueDevice(s.db, s.services.config.deviceKeys, s.userId, 'Synthetic trusted device', s.clock.now(), s.services.config.devices);
  const m1 = (await createMemory(ctx, { category: 'fact', content: 'Synthetic memory', subject: 'owner', attribute: 'colour', evidence, status: 'active', change: 'created' })).memory;
  await correctMemory(ctx, m1.id, { content: 'Synthetic memory corrected', reason: 'synthetic reason', evidence });
  await setStatus(ctx, m1.id, 'outdated');
  const m2 = (await createMemory(ctx, { category: 'fact', content: 'Synthetic memory to delete', evidence, status: 'active', change: 'created' })).memory;
  const e1 = (await createEntity(ctx, { type: 'person', title: 'Synthetic person', note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(ctx, { type: 'person', title: 'Synthetic second person', evidence })).entity;
  // Created and kept as created (never corrected or erased): their insert alone is under test.
  await createMemory(ctx, { category: 'fact', content: 'Synthetic memory kept', evidence, status: 'active', change: 'created' });
  await createEntity(ctx, { type: 'place', title: 'Synthetic place kept', evidence });
  await addVersion(ctx, e1.id, { change: 'corrected', title: 'Synthetic person corrected', note: 'synthetic correction note', evidence });
  const link = await createLink(ctx, { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  await correctLink(ctx, link.id, { note: 'synthetic corrected link note', evidence });
  await deleteMemory(ctx, m2.id);
  await deleteEntity(ctx, e2.id);
  expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  expect((await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ imported: 5 });
  expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ imported: 0, unchanged: 5 });
  for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar']]) expect((await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const prepared = operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request: 'Add an event called Synthetic team lunch on 2026-12-18 at 12:30', clientRequestId: crypto.randomUUID() })).body);
  const approved = actionResponseSchema.parse((await s.json('POST', `/actions/${prepared.action!.id}/approve`, { approvalToken: prepared.action!.approvalToken })).body).action as ActionInfo;
  const done = (await s.json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id })).body!['action'] as ActionInfo;
  expect(done.status).toBe('completed');
  // A payload change (a new revision: payload, summary and unkeyed hash written again).
  for (const [capability, resource] of [['prepare', 'preferences']]) expect((await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const proposed = (await s.json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic first' } })).body!['action'] as ActionInfo;
  expect((await s.json('PUT', `/actions/${proposed.id}/payload`, { payload: { text: 'Synthetic changed' } })).status).toBe(200);
  // Reconnecting an integration (a new credential reference).
  expect((await s.json('POST', '/integrations/mock_calendar/disconnect')).status).toBe(200);
  expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  const claim = await claimRequest(s.db, s.userId, 'req-c1-000001', await requestHash(undefined, 'Synthetic exchange'), s.clock.now(), STALE, requestInput(undefined, 'Synthetic exchange'));
  expect('claimed' in claim).toBe(true);
  return { conv, m1, e1, action: done };
}

/** Rows written after the marks: [table.column, non-empty plaintext values stored, values with a copy]. */
async function storedPlaintext(s: S) {
  const found: string[] = [];
  for (const f of FIELD_REGISTRY) {
    const rows = await s.db.all<{ v: string | null; ct: string | null }>(`SELECT ${f.column} AS v, ${f.ctColumn} AS ct FROM ${f.table} WHERE rowid > ?`, [s.marks.get(f.table) ?? 0]);
    // (Erasure writes the fixed, non-personal tombstone value '{}': allowed after commitment by design.)
    for (const r of rows) if (r.v !== null && r.v !== '' && r.v !== '{}') found.push(`${f.table}.${f.column}`);
  }
  for (const [table, column] of DERIVED) {
    const rows = await s.db.all<{ v: string | null }>(`SELECT ${column} AS v FROM ${table} WHERE rowid > ?`, [s.marks.get(table) ?? 0]);
    for (const r of rows) if (r.v !== null && r.v !== '') found.push(`${table}.${column}`);
  }
  return [...new Set(found)].sort();
}

describe('F10.12 Stage C preparation part 1: no plaintext stored after commitment', () => {
  it('after commitment every write path works and stores no plaintext or derived plaintext; reads return the values', async () => {
    const s = await setup({ commit: true });
    const { conv, m1, e1, action } = await everyWritePath(s);
    expect(await storedPlaintext(s)).toEqual([]);
    // Every encrypted value written is present as its copy, and decrypts.
    let copies = 0;
    for (const f of FIELD_REGISTRY) {
      const rows = await s.db.all<{ rowId: string; ownerId: string; v: number | null; ct: string | null }>(
        `SELECT ${f.idColumn} AS rowId, ${f.ownerColumn} AS ownerId, ${f.versionColumn ?? 'NULL'} AS v, ${f.ctColumn} AS ct FROM ${f.table} WHERE rowid > ? AND ${f.ctColumn} IS NOT NULL`,
        [s.marks.get(f.table) ?? 0],
      );
      for (const r of rows) {
        expect(typeof (await readEncryptedField(s.keys, f, { rowId: r.rowId, ownerId: r.ownerId, recordVersion: r.v }, r.ct!)), `${f.table}.${f.column}`).toBe('string');
        copies++;
      }
    }
    expect(copies).toBeGreaterThan(30);
    // Reads (from the copies).
    expect(JSON.stringify((await s.json('GET', `/assistant/conversations/${conv}/messages`)).body)).toContain('Synthetic answer');
    expect(JSON.stringify((await s.json('GET', '/memories?q=corrected')).body)).toContain('Synthetic memory corrected');
    expect((await s.json('GET', `/memories/${m1.id}`)).body!['memory'].content).toBe('Synthetic memory corrected');
    expect(JSON.stringify((await s.json('GET', `/life/entities/${e1.id}`)).body)).toContain('Synthetic person corrected');
    expect(JSON.stringify((await s.json('GET', '/integrations/records')).body)).toContain('Synthetic dentist check-up');
    expect(JSON.stringify((await s.json('GET', `/actions/${action.id}`)).body)).toContain('Synthetic team lunch');
    expect(JSON.stringify((await s.json('GET', '/assistant/preferences')).body)).toContain('Synthetic preference');
    // Exchange requests: keyed hash only, recorded as cleared at creation; retries match by the keyed hash.
    const req = (await s.db.first<Record<string, string | null>>("SELECT request_hash, request_mac, request_hash_cleared_at, created_at FROM exchange_requests WHERE client_request_id = 'req-c1-000001'"))!;
    expect(req).toMatchObject({ request_hash: null, request_hash_cleared_at: req['created_at'] });
    expect(req['request_mac']).toMatch(/^hmac:v1:/);
    await expect(claimRequest(s.db, s.userId, 'req-c1-000001', await requestHash(undefined, 'Synthetic exchange'), s.clock.now(), STALE, requestInput(undefined, 'Synthetic exchange'))).rejects.toMatchObject({ code: 'request_in_progress' });
    await expect(claimRequest(s.db, s.userId, 'req-c1-000001', await requestHash(undefined, 'Different'), s.clock.now(), STALE, requestInput(undefined, 'Different'))).rejects.toMatchObject({ code: 'request_id_reused' });
    expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
  });

  it('before commitment the same paths store their plaintext exactly as before', async () => {
    const s = await setup({ commit: false });
    await everyWritePath(s);
    const stored = await storedPlaintext(s);
    for (const expected of ['messages.content', 'conversations.title', 'memories.content', 'memories.search_text', 'life_entities.title', 'integration_records.title', 'integration_records.content_hash', 'action_requests.payload', 'action_requests.payload_hash', 'exchange_requests.request_hash', 'user_preferences.text', 'sessions.device_label', 'trusted_devices.label']) {
      expect(stored, expected).toContain(expected);
    }
  });

  it('the database: after commitment an unkeyed request hash is refused, and a keyed-only request must be recorded as cleared at creation', async () => {
    for (const committed of [false, true]) {
      const s = await setup({ commit: committed });
      const ts = s.clock.now().toISOString();
      const insert = (hash: string | null, mac: string | null, cleared: string | null) =>
        s.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, request_mac, status, claim, created_at, updated_at, request_hash_cleared_at) VALUES (?, ?, ?, ?, ?, 'pending', 'c', ?, ?, ?)", [crypto.randomUUID(), s.userId, `req-${crypto.randomUUID().slice(0, 12)}`, hash, mac, ts, ts, cleared]);
      const mac = `hmac:v1:ik1:${'a'.repeat(64)}`;
      if (committed) {
        // Derived search text is never inserted after commitment.
        await expect(s.db.run("INSERT INTO memories (id, user_id, kind, content, search_text, status, version, created_at, updated_at) VALUES ('mx', ?, 'fact', NULL, 'plain words', 'active', 1, ?, ?)", [s.userId, ts, ts])).rejects.toThrow(/plaintext_after_commitment|CHECK|dual_write|keyed_hash/);
        await expect(s.db.run("INSERT INTO life_entities (id, user_id, type, title, search_text, status, version, created_at, updated_at) VALUES ('lx', ?, 'person', NULL, 'plain words', 'active', 1, ?, ?)", [s.userId, ts, ts])).rejects.toThrow(/plaintext_after_commitment|CHECK|dual_write/);
        await expect(insert('b'.repeat(64), mac, null)).rejects.toThrow(/request_hash_required/);
        await expect(insert(null, null, ts)).rejects.toThrow(/request_hash_required/);
        await expect(insert(null, mac, null)).rejects.toThrow(/request_hash_required|CHECK/);
        await expect(insert(null, mac, '2026-01-01T00:00:00.000Z')).rejects.toThrow(/request_hash_required/);
        await insert(null, mac, ts);
      } else {
        await expect(insert(null, mac, ts)).rejects.toThrow(/request_hash_required/);
        await insert('b'.repeat(64), mac, null);
      }
    }
  });
});
