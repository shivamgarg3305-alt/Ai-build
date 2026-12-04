// F10.8: the encrypted read path (src/crypto/encrypted-read.ts). Synthetic data and synthetic keys only.
// Reads come from the encrypted copies exactly when encryption_state is 'verified'; otherwise nothing changes.
import { actionResponseSchema, operatorPrepareResponseSchema, type ActionInfo } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange } from '../src/assistant/conversations';
import { addPreference } from '../src/assistant/store';
import { issueDevice } from '../src/auth/devices';
import { createSession } from '../src/auth/sessions';
import { encryptField, randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { readerFor, setSearchLimits } from '../src/crypto/encrypted-read';
import { FIELD_REGISTRY, encryptForField, rollbackBackfill, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { addKeyVersion, initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import type { Database } from '../src/db/types';
import { recallLife } from '../src/life/recall';
import { addVersion, createEntity, createLink, deleteEntity } from '../src/life/graph';
import { retrieveForMessage } from '../src/memory/capture';
import { correctMemory, createMemory, deleteMemory, getMemory, type VaultContext } from '../src/memory/vault';
import { client, createTestApp, CSRF_HEADERS, PASSWORD, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-04T12:00:00.000Z');
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source note' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.8 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

async function setup(options: { configureKeys?: boolean; secret?: string; db?: Database } = {}) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = options.secret ?? toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now, ...(options.db ? { db: options.db } : {}) }, migrate: !options.db, env: options.configureKeys === false ? {} : { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = options.db
    ? (sessionTokenOf(await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) })) ?? '')
    : await registerOwner(app.app);
  const db = options.db ?? app.db; // (an existing database: the app was built on it)
  const userId = (await db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const wk = await importServerWrappingKey('w1', secret);
  const rk = generateRecoveryKey();
  const kctx = () => ({ db, auditKeys, userId, now: clock.now(), wrapKeys: [wk] });
  const bctx = () => ({ db, auditKeys, userId, now: clock.now() });
  const vctx = (): VaultContext => ({ db, auditKeys, userId, now: clock.now() });
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const reauth = async () => expect((await api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  return { ...app, db, clock, secret, userId, rk, wk, kctx, bctx, vctx, api, json, reauth, token: () => token };
}
type S = Awaited<ReturnType<typeof setup>>;

/** A synthetic corpus across every encrypted field, part written before encryption, part while it is on. */
async function corpus(s: S) {
  const ctx = s.vctx();
  const ids: Record<string, string> = {};
  const conv = crypto.randomUUID();
  await appendExchange(s.db, s.userId, { conversationId: conv, create: true, userMessage: 'Synthetic question about the garden', reply: { content: 'Synthetic answer about the garden', metadata: {} } } as never, s.clock.now());
  ids['conv'] = conv;
  await addPreference(s.db, s.userId, 'Synthetic preference: short answers', s.clock.now());
  await createSession(s.db, s.services.config.sessionKeys, s.userId, s.services.config.session, s.clock.now(), { deviceLabel: 'Synthetic laptop label' });
  await issueDevice(s.db, s.services.config.deviceKeys, s.userId, 'Synthetic trusted phone', s.clock.now(), s.services.config.devices);
  const mem = async (name: string, content: string, subject: string | null = null, attribute: string | null = null) => {
    ids[name] = (await createMemory(ctx, { category: 'fact', content, subject, attribute, evidence, status: 'active', change: 'created' })).memory.id;
  };
  await mem('blood', 'Blood type is O+', 'owner', 'blood type');
  await mem('colour', 'Favourite colour is green', 'owner', 'favourite colour');
  await mem('garden', 'Grows synthetic tomatoes in the garden');
  await mem('accent', 'Lives near the Älvsjö synthetic station'); // non-ASCII (ASCII-only LIKE folding)
  await mem('dots', '...', 'owner', 'blood type'); // normalises to nothing
  await correctMemory(ctx, ids['colour']!, { content: 'Favourite colour is blue', reason: 'synthetic reason', evidence });
  // Only an OLDER version holds a non-ASCII word: history search folds case with SQLite's ASCII-only lower().
  await mem('moved', 'Lived by Ängen synthetic park');
  await correctMemory(ctx, ids['moved']!, { content: 'Lives in a synthetic town', reason: null, evidence });
  ids['dated'] = (await createMemory(ctx, { category: 'event', content: 'Synthetic dated harvest', evidence, eventTime: { value: '2026-11-01', precision: 'day' }, status: 'active', change: 'created' })).memory.id; // on the timeline
  await mem('gone', 'Synthetic deleted memory');
  await deleteMemory(ctx, ids['gone']!);
  const e1 = (await createEntity(ctx, { type: 'person', title: 'Synthetic gardener Asha', note: 'met at the garden', evidence })).entity;
  const e2 = (await createEntity(ctx, { type: 'project', title: 'Synthetic garden project', details: { description: 'tomatoes and herbs' }, evidence })).entity;
  await addVersion(ctx, e2.id, { change: 'corrected', title: 'Synthetic garden project renamed', evidence });
  const link = await createLink(ctx, { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  const e3 = (await createEntity(ctx, { type: 'person', title: 'Synthetic erased person', evidence })).entity;
  await deleteEntity(ctx, e3.id);
  Object.assign(ids, { e1: e1.id, e2: e2.id, link: link.id });
  // Integrations and a controlled action, through the API.
  await s.reauth();
  expect((await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar']]) expect((await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const prepared = operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request: 'Add an event called Synthetic team lunch on 2026-12-18 at 12:30', clientRequestId: crypto.randomUUID() })).body);
  const approved = actionResponseSchema.parse((await s.json('POST', `/actions/${prepared.action!.id}/approve`, { payloadHash: prepared.action!.payloadHash })).body).action as ActionInfo;
  expect((await s.json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id })).status).toBe(200);
  ids['action'] = approved.id;
  ids['record'] = (await s.db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!.id;
  // Permission for recall.
  expect((await s.json('PUT', '/permissions', { capability: 'read', resource: 'memories', state: 'enabled' })).status).toBe(200);
  return ids;
}

/** Every read the application serves, as the owner sees it. */
async function snapshot(s: S, ids: Record<string, string>) {
  const paths = [
    '/auth/me', '/auth/sessions', '/auth/devices',
    '/assistant/preferences', '/assistant/personality', '/assistant/conversations', '/assistant/conversations/current',
    `/assistant/conversations/${ids['conv']!}`, `/assistant/conversations/${ids['conv']!}/messages`,
    '/notifications/preferences',
    '/memories', '/memories?q=garden', '/memories?q=BLOOD%20type', '/memories?q=green&history=1', '/memories?q=%C3%A4lvsj%C3%B6', '/memories?q=%C3%84lvsj%C3%B6', '/memories?q=%C3%A4ngen&history=1', '/memories?q=ngen&history=1', '/memories?q=lived&history=1', '/memories?limit=2', '/memories?status=deleted',
    `/memories/${ids['blood']!}`, `/memories/${ids['colour']!}`, `/memories/${ids['gone']!}`, 'POST /memories/export/plaintext',
    '/life/entities', '/life/entities?q=garden', '/life/entities?q=tomatoes', `/life/entities/${ids['e1']!}`, `/life/entities/${ids['e2']!}`, `/life/links/${ids['link']!}`,
    '/life/timeline', '/life/timeline?q=garden', 'POST /life/export/plaintext',
    '/integrations', '/integrations/records', '/integrations/records?history=1',
    '/actions', `/actions/${ids['action']!}`, '/operator/sandbox',
  ];
  const out: Record<string, unknown> = {};
  for (const p of paths) {
    // (Exports since F10.9: the confirmed readable export, so the whole archive is compared.)
    const res = p.startsWith('POST ') ? await s.api('POST', p.slice(5), { confirmation: 'EXPORT WITHOUT ENCRYPTION' }) : await s.api('GET', p);
    out[p] = { status: res.status, body: (await res.text()).replace(/"requestId":"[^"]*"/g, '"requestId":"-"') };
  }
  out['recall:memories'] = await retrieveForMessage(s.db, s.userId, 'what about the garden and my blood type?');
  out['recall:life'] = await recallLife(s.db, s.userId, ['garden', 'asha']);
  return out;
}
const state = async (s: S) => (await s.db.first<{ state: string }>('SELECT state FROM encryption_state'))!.state;
const verify = async (s: S) => {
  const keys = await loadKeyHierarchy(s.kctx());
  await runBackfill(s.bctx(), keys);
  const report = await verifyBackfill(s.bctx(), keys);
  expect(report.ok, JSON.stringify(report.searchText)).toBe(true);
  expect(await state(s)).toBe('verified');
  return keys;
};
/** Builds the corpus and a verified database; returns the snapshot taken while reads were still plaintext. */
async function verifiedWithBaseline() {
  const s = await setup();
  await initialiseKeyHierarchy(s.kctx(), s.rk);
  const keys0 = await loadKeyHierarchy(s.kctx());
  const half = await corpus(s); // written while encryption is off: copies come from the backfill
  await startBackfill(s.bctx(), keys0);
  await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic garden memory written while encrypting', evidence, status: 'active', change: 'created' });
  const plaintext = await snapshot(s, half); // 'backfilling': still plaintext reads
  const keys = await verify(s);
  return { s, ids: half, plaintext, keys };
}

describe('F10.8 encrypted reads give exactly the plaintext answers', () => {
  it('every read endpoint, search, export and recall: identical in plaintext and encrypted mode', async () => {
    const { s, ids, plaintext } = await verifiedWithBaseline();
    const encrypted = await snapshot(s, ids);
    for (const key of Object.keys(plaintext)) expect(encrypted[key], key).toEqual(plaintext[key]);
    expect(Object.values(plaintext).every((v) => (v as { status?: number }).status === undefined || (v as { status: number }).status === 200)).toBe(true);
  });

  it('they really come from the copies: with every text copy re-written, no original plaintext appears anywhere', async () => {
    const { s, ids, keys } = await verifiedWithBaseline();
    const JSON_FIELDS = new Set(['personality_settings.settings', 'notification_preferences.preferences', 'memories.metadata', 'life_entity_versions.details', 'action_requests.payload', 'action_requests.result', 'users.email']);
    const originals: string[] = [];
    for (const f of FIELD_REGISTRY) {
      if (JSON_FIELDS.has(`${f.table}.${f.column}`)) continue;
      const rows = await s.db.all<{ id: string; owner: string; v: number | null; plain: string }>(
        `SELECT ${f.idColumn} AS id, ${f.ownerColumn} AS owner, ${f.versionColumn ?? 'NULL'} AS v, ${f.column} AS plain FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`,
      );
      for (const r of rows) {
        if (/[a-z]{3}/i.test(r.plain) && r.plain.length >= 6) originals.push(r.plain);
        const marked = `«enc»${[...r.plain].reverse().join('')}`;
        const ct = await encryptForField(keys, f, { rowId: r.id, ownerId: r.owner, recordVersion: r.v }, marked);
        await s.db.run(`UPDATE ${f.table} SET ${f.ctColumn} = ? WHERE ${f.idColumn} = ?`, [ct, r.id]); // copy-only: allowed
      }
    }
    // Text also held in a JSON field (left unmarked, e.g. a sandbox title inside its action payload) is not counted.
    const jsonPlain = (await Promise.all(FIELD_REGISTRY.filter((f) => JSON_FIELDS.has(`${f.table}.${f.column}`)).map((f) => s.db.all<{ p: string | null }>(`SELECT ${f.column} AS p FROM ${f.table}`)))).flat().map((r) => r.p ?? '').join('\n');
    originals.splice(0, originals.length, ...originals.filter((o) => !jsonPlain.includes(o)));
    expect(originals.length).toBeGreaterThan(20);
    const after = JSON.stringify(await snapshot(s, ids));
    expect(after).toContain('«enc»');
    for (const o of originals) expect(after, o).not.toContain(JSON.stringify(o).slice(1, -1));
  });

  it('with the plaintext columns poisoned (copies keeping the true values), every answer is unchanged', async () => {
    const { s, ids, keys } = await verifiedWithBaseline();
    const before = await snapshot(s, ids);
    // Fields whose plaintext also drives a keyed hash (email, memory subject/attribute, imported title/body/id) cannot
    // change without a new hash; every other encrypted field is poisoned, its copy re-sealed with the true value.
    const DRIVES_HASH = new Set(['users.email', 'memories.subject', 'memories.attribute', 'integration_records.title', 'integration_records.body', 'integration_records.external_id']);
    let poisoned = 0;
    for (const f of FIELD_REGISTRY) {
      if (DRIVES_HASH.has(`${f.table}.${f.column}`)) continue;
      const rows = await s.db.all<{ id: string; owner: string; v: number | null; plain: string }>(
        `SELECT ${f.idColumn} AS id, ${f.ownerColumn} AS owner, ${f.versionColumn ?? 'NULL'} AS v, ${f.column} AS plain FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`,
      );
      for (const r of rows) {
        const ct = await encryptForField(keys, f, { rowId: r.id, ownerId: r.owner, recordVersion: r.v }, r.plain); // fresh nonce: a new copy
        // (Rows the existing rules keep immutable, such as tombstones and append-only versions, refuse it: skipped.)
        const done = await s.db.run(`UPDATE ${f.table} SET ${f.column} = ?, ${f.ctColumn} = ? WHERE ${f.idColumn} = ?`, [`PLAINTEXT-POISON-${poisoned}`, ct, r.id]).then(() => true, () => false);
        if (done) poisoned++;
      }
    }
    expect(poisoned).toBeGreaterThan(15);
    const after = await snapshot(s, ids);
    for (const key of Object.keys(before)) expect(after[key], key).toEqual(before[key]);
    expect(JSON.stringify(after)).not.toContain('PLAINTEXT-POISON');
  });

  it('while reads are encrypted, no query filters or matches on a plaintext value', async () => {
    const { s, ids } = await verifiedWithBaseline();
    const selects: string[] = [];
    for (const m of ['all', 'first'] as const) {
      const real = (s.db[m] as (...a: unknown[]) => unknown).bind(s.db);
      vi.spyOn(s.db, m).mockImplementation(((sql: string, params?: unknown[]) => {
        selects.push(sql);
        return real(sql, params);
      }) as never);
    }
    await snapshot(s, ids);
    // Sign-in, a duplicate refusal, a correction (conflicts), a life duplicate check and an import: the lookups.
    expect((await s.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'OWNER@example.test', password: PASSWORD }) })).status).toBe(200);
    await expect(createMemory(s.vctx(), { category: 'fact', content: 'blood TYPE is o+', evidence, status: 'active', change: 'created' })).rejects.toMatchObject({ code: 'duplicate_memory' });
    await correctMemory(s.vctx(), ids['blood']!, { content: 'Blood type is AB-', reason: null, evidence });
    await createEntity(s.vctx(), { type: 'person', title: 'synthetic GARDENER asha', evidence });
    expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    const plaintextPredicate = /\bsearch_text\s*(=|<>|LIKE)|\b(email|external_id|subject|attribute|title|content|text|label|device_label)\s*(=|LIKE)\s*\?|lower\((title|h\.content)\)/i;
    const offending = selects.filter((q) => /^\s*SELECT/i.test(q) && plaintextPredicate.test(q.replace(/\b\w+_(ct|mac)\b/g, '')));
    expect(offending).toEqual([]);
    expect(selects.length).toBeGreaterThan(100);
  });

  it('plaintext and encrypted modes switch cleanly: backfilling and rollback read plaintext again, unchanged', async () => {
    const { s, ids, plaintext } = await verifiedWithBaseline();
    await rollbackBackfill(s.bctx());
    expect(await state(s)).toBe('plaintext');
    const back = await snapshot(s, ids);
    for (const key of Object.keys(plaintext)) expect(back[key], key).toEqual(plaintext[key]);
  });
});

describe('F10.8 verification guards the search semantics', () => {
  it('a row whose stored search text differs from its content (a pre-0014 memory) blocks verified', async () => {
    const s = await setup();
    const keys = (await initialiseKeyHierarchy(s.kctx(), s.rk), await loadKeyHierarchy(s.kctx()));
    const m = (await createMemory(s.vctx(), { category: 'fact', content: '  Legacy, Synthetic  Memory!  ', evidence, status: 'active', change: 'created' })).memory;
    await s.db.run("UPDATE memories SET search_text = lower(content) WHERE id = ?", [m.id]); // as migration 0014 wrote it
    await startBackfill(s.bctx(), keys);
    await runBackfill(s.bctx(), keys);
    const report = await verifyBackfill(s.bctx(), keys);
    expect(report.ok).toBe(false);
    expect(report.searchText).toEqual([{ table: 'memories', rowIds: [m.id] }, { table: 'life_entities', rowIds: [] }]);
    expect(await state(s)).toBe('backfilling'); // reads stay plaintext: never a search that answers differently
  });
});

describe('F10.8 fail closed: never a plaintext fallback while verified', () => {
  const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

  it('a damaged copy (authentication tag) refuses the read with no content', async () => {
    const { s, ids } = await verifiedWithBaseline();
    const ct = (await s.db.first<{ content_ct: string }>('SELECT content_ct FROM memories WHERE id = ?', [ids['blood']!]))!.content_ct;
    const flipped = ct.slice(0, -2) + (ct.at(-2) === 'A' ? 'B' : 'A') + ct.at(-1);
    await s.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [flipped, ids['blood']!]);
    const res = await s.api('GET', `/memories/${ids['blood']!}`);
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain('encryption_integrity_error');
    expect(body).not.toContain('Blood type');
    // The search over that row refuses too (never skips it silently or shows the plaintext).
    expect((await s.api('GET', '/memories?q=blood')).status).toBe(500);
  });

  it('a copy moved to another row, column or record version, or under an unknown key version, is refused', async () => {
    const { s, ids, keys } = await verifiedWithBaseline();
    const get = async (sql: string, p: unknown[]) => (await s.db.first<{ c: string }>(sql, p as never))!.c;
    const blood = await get('SELECT content_ct AS c FROM memories WHERE id = ?', [ids['blood']!]);
    // Another row.
    await s.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [blood, ids['garden']!]);
    expect(await errorOf(await s.api('GET', `/memories/${ids['garden']!}`))).toBe('encryption_integrity_error');
    // Another column (subject has a value on 'blood').
    await s.db.run('UPDATE memories SET subject_ct = ? WHERE id = ?', [blood, ids['blood']!]);
    expect(await errorOf(await s.api('GET', `/memories/${ids['blood']!}`))).toBe('encryption_integrity_error');
    // An older record version: 'colour' was corrected to version 2; a copy bound to version 1 is refused.
    const v1 = await encryptField(keys.dataKeys, { table: 'memories', column: 'content', rowId: ids['colour']!, ownerId: s.userId, recordVersion: 1 }, 'Favourite colour is blue');
    await s.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [v1, ids['colour']!]);
    expect(await errorOf(await s.api('GET', `/memories/${ids['colour']!}`))).toBe('encryption_integrity_error');
    // Another owner (bound to someone else).
    const other = await encryptField(keys.dataKeys, { table: 'user_preferences', column: 'text', rowId: 'x', ownerId: 'someone-else', recordVersion: null }, 'x');
    await s.db.run('UPDATE user_preferences SET text_ct = ?', [other]);
    expect(await errorOf(await s.api('GET', '/assistant/preferences'))).toBe('encryption_integrity_error');
    // An unknown (retired or never-held) key version.
    await s.db.run("UPDATE conversations SET title_ct = 'enc:v1:dk9:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'");
    expect(await errorOf(await s.api('GET', '/assistant/conversations'))).toBe('encryption_integrity_error');
  });

  it('a value whose copy is missing is refused, not read from plaintext; an empty value reads as empty', async () => {
    const { s, ids } = await verifiedWithBaseline();
    await s.db.run('UPDATE memories SET content_ct = NULL WHERE id = ?', [ids['garden']!]); // copy-only change
    const res = await s.api('GET', `/memories/${ids['garden']!}`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('tomatoes');
    const erased = (await s.json('GET', `/memories/${ids['gone']!}`)).body as { memory: { content: string; subject: string | null } };
    expect([erased.memory.content, erased.memory.subject]).toEqual(['', null]);
  });

  it('keys missing or not loadable: reads refuse with 503 and show nothing', async () => {
    const { s, ids } = await verifiedWithBaseline();
    // The same database served without its wrapping key; the owner's existing session (no key needed to authenticate).
    const noKeys = createTestApp({ migrate: false, overrides: { db: s.db, now: s.clock.now } });
    const asOwner = client(noKeys.app, s.token());
    for (const p of [`/memories/${ids['blood']!}`, '/memories?q=garden', '/assistant/preferences', '/integrations/records']) {
      const res = await asOwner('GET', p);
      expect(res.status, p).toBe(503);
      const body = await res.text();
      expect(body).toContain('encryption_unavailable');
      expect(body).not.toMatch(/Blood|garden|preference/i);
    }
    // A wrong wrapping key (same id, other secret) is refused the same way.
    const wrong = createTestApp({ migrate: false, overrides: { db: s.db, now: s.clock.now }, env: { CONTENT_WRAP_KEYS: `w1:${toBase64Url(randomKeyBytes())}` } });
    expect((await client(wrong.app, s.token())('GET', `/memories/${ids['blood']!}`)).status).toBe(503);
    // Even sign-in fails closed (the email is matched through the owner's keyed lookup).
    const login = await noKeys.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(login.status).toBe(503);
  });

  it('a row of another owner, or a record that changed between the read and its copy, is never shown', async () => {
    const { s, ids, keys } = await verifiedWithBaseline();
    const reader = await readerFor(s.db, s.userId);
    const row = await s.db.first<{ id: string; content: string; version: number }>('SELECT id, content, version FROM memories WHERE id = ?', [ids['colour']!]);
    await expect(readerFor(s.db, 'someone-else').then((r) => r.open('memories', [row!]))).rejects.toMatchObject({ code: 'encryption_unavailable' });
    await expect(reader.open('memories', [{ ...row!, version: 1 }])).rejects.toMatchObject({ status: 409, code: 'record_changed' });
    await expect(reader.open('memories', [{ ...row!, id: 'vanished' }])).rejects.toMatchObject({ code: 'record_changed' });
    // A row that belongs to another owner (written with encryption off): refused by the owner check, never decrypted.
    await s.db.run("UPDATE encryption_state SET state = 'plaintext'");
    await s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u2', 'u2@example.test', 'U', 'x')");
    await s.db.run("INSERT INTO user_preferences (id, user_id, text, created_at) VALUES ('p2', 'u2', 'synthetic other preference', 'n')");
    await s.db.run("UPDATE encryption_state SET state = 'backfilling'");
    await s.db.run("UPDATE encryption_state SET state = 'verified'");
    const verifiedReader = await readerFor(s.db, s.userId);
    await expect(verifiedReader.open('user_preferences', [{ id: 'p2', text: 'x' }])).rejects.toMatchObject({ code: 'encryption_integrity_error' });
    // Even a copy that WOULD decrypt for this owner (sealed for this owner and this row id), planted in the other
    // owner's row, is refused: the row's owner is checked before anything is decrypted.
    const planted = await encryptField(keys.dataKeys, { table: 'user_preferences', column: 'text', rowId: 'p2', ownerId: s.userId, recordVersion: null }, 'planted');
    await s.db.run("UPDATE user_preferences SET text_ct = ? WHERE id = 'p2'", [planted]); // copy-only change: allowed
    await expect(verifiedReader.open('user_preferences', [{ id: 'p2', text: 'x' }])).rejects.toMatchObject({ code: 'encryption_integrity_error' });
  });
});

describe('F10.8 search: bounded, ordered, never silently truncated', () => {
  it('pages through candidates in bounded batches, in the same order, with the same results', async () => {
    const { s, ids, plaintext } = await verifiedWithBaseline();
    const restore = setSearchLimits({ batch: 2 });
    const seen: { sql: string; limit: number }[] = [];
    const realAll = s.db.all.bind(s.db);
    vi.spyOn(s.db, 'all').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/LIMIT \? OFFSET \?$/.test(sql.trim())) seen.push({ sql, limit: Number((params ?? []).at(-2)) });
      return realAll(sql, params as never) as never;
    });
    try {
      const encrypted = await snapshot(s, ids);
      for (const key of Object.keys(plaintext)) expect(encrypted[key], key).toEqual(plaintext[key]);
    } finally {
      restore();
    }
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.every((q) => q.limit >= 1 && q.limit <= 2)).toBe(true); // every candidate read is one bounded batch
  });

  it('past the candidate limit it says `limited` (API and page), and not before', async () => {
    const { s } = await verifiedWithBaseline();
    // 'garden' matches the newest memory and an older one; with room for only 1 candidate, the older is not reached.
    let restore = setSearchLimits({ maxCandidates: 1 });
    const limited = (await s.json('GET', '/memories?q=garden')).body as { memories: unknown[]; limited?: boolean };
    restore();
    expect(limited.limited).toBe(true);
    expect(limited.memories.length).toBeLessThan(((await s.json('GET', '/memories?q=garden')).body as { memories: unknown[] }).memories.length);
    // With room for everything: complete, and no flag at all.
    expect('limited' in ((await s.json('GET', '/memories?q=garden')).body as object)).toBe(false);
    // Exactly as many candidates as the limit allows: every one was examined, so not limited.
    const candidates = (await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE user_id = ? AND status IN ('candidate', 'active', 'outdated', 'disputed')", [s.userId]))!.n;
    restore = setSearchLimits({ maxCandidates: candidates });
    const exact = (await s.json('GET', '/memories?q=zzz-never-matches')).body as { memories: unknown[]; limited?: boolean };
    restore();
    expect([exact.memories.length, 'limited' in exact]).toEqual([0, false]);
    // The time budget, likewise (an exhausted budget with candidates left).
    restore = setSearchLimits({ budgetMs: -1 });
    expect(((await s.json('GET', '/life/entities?q=garden')).body as { limited?: boolean }).limited).toBe(true);
    restore();
    expect('limited' in ((await s.json('GET', '/life/entities?q=garden')).body as object)).toBe(false);
  });

  it('a failure part-way through a search writes nothing and shows nothing', async () => {
    const { s, ids } = await verifiedWithBaseline();
    const before = await s.db.all('SELECT * FROM memories ORDER BY rowid');
    // The oldest memory's copy is damaged: the search fails when it reaches it, after reading newer candidates.
    await s.db.run('UPDATE memories SET content_ct = (SELECT content_ct FROM memories WHERE id = ?) WHERE id = ?', [ids['garden']!, ids['blood']!]);
    const res = await s.api('GET', '/memories?q=type');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/Blood|tomatoes/);
    const after = await s.db.all('SELECT * FROM memories ORDER BY rowid');
    expect(after.map((r) => ({ ...(r as object), content_ct: null }))).toEqual(before.map((r) => ({ ...(r as object), content_ct: null })));
  });
});

describe('F10.8 keys, permissions and leakage', () => {
  it('a data-key rotation: older copies still read, newer ones use the new version', async () => {
    const { s, ids } = await verifiedWithBaseline();
    await addKeyVersion(s.kctx(), 'dk', s.rk);
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic memory after rotation', evidence, status: 'active', change: 'created' })).memory;
    expect((await s.db.first<{ c: string }>('SELECT content_ct AS c FROM memories WHERE id = ?', [m.id]))!.c).toMatch(/^enc:v1:dk2:/);
    expect((await s.db.first<{ c: string }>('SELECT content_ct AS c FROM memories WHERE id = ?', [ids['blood']!]))!.c).toMatch(/^enc:v1:dk1:/);
    expect(((await s.json('GET', `/memories/${m.id}`)).body as { memory: { content: string } }).memory.content).toBe('Synthetic memory after rotation');
    expect(((await s.json('GET', `/memories/${ids['blood']!}`)).body as { memory: { content: string } }).memory.content).toBe('Blood type is O+');
  });

  it('sign-in, permissions and recent re-authentication are unchanged while reads are encrypted', async () => {
    const { s, ids } = await verifiedWithBaseline();
    // Sign-in through the keyed email lookup, in any case.
    for (const email of ['owner@example.test', '  OWNER@Example.TEST ']) {
      const res = await s.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email, password: PASSWORD }) });
      expect(res.status, email).toBe(200);
    }
    const bad = await s.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'nobody@example.test', password: PASSWORD }) });
    expect(bad.status).toBe(401);
    expect((await s.app.request('/api/v1/memories')).status).toBe(401);
    await s.reauth();
    expect((await s.json('PUT', '/permissions', { capability: 'read', resource: 'memories', state: 'disabled' })).status).toBe(200);
    s.clock.advance(60 * 60_000); // the re-authentication window has passed
    const del = await s.api('DELETE', `/memories/${ids['garden']!}`);
    expect(del.status).toBe(403);
    expect(((await del.json()) as { error: { code: string } }).error.code).toBe('reauth_required');
    // Recall without the read permission returns nothing, as before.
    expect(await retrieveForMessage(s.db, s.userId, 'garden')).toMatchObject({ permitted: false, lines: [] });
  });

  it('no plaintext, copy or key material in logs or audit entries from encrypted reads and refusals', async () => {
    const { s, ids } = await verifiedWithBaseline();
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    const auditBefore = (await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n;
    await snapshot(s, ids);
    await s.db.run('UPDATE memories SET content_ct = (SELECT content_ct FROM memories WHERE id = ?) WHERE id = ?', [ids['garden']!, ids['blood']!]);
    await s.api('GET', `/memories/${ids['blood']!}`);
    const copies = (await s.db.all<{ c: string }>('SELECT content_ct AS c FROM memories WHERE content_ct IS NOT NULL')).map((r) => r.c.split(':').at(-1)!);
    const haystack = [logs.join('\n'), JSON.stringify(await s.db.all('SELECT * FROM audit_logs WHERE rowid > ?', [auditBefore]))].join('\n');
    for (const secret of ['Blood type', 'tomatoes', 'Synthetic gardener', 'Synthetic preference', s.secret, ...copies]) expect(haystack, secret.slice(0, 12)).not.toContain(secret);
    expect(haystack).not.toMatch(/hmac:v1:|enc:v1:/);
  });

  it('internal reads (the owner email, a credential reference) also come from the copies', async () => {
    const { s, keys } = await verifiedWithBaseline();
    const { getOwnerEmail } = await import('../src/auth/owner');
    const f = (table: string, column: string) => FIELD_REGISTRY.find((x) => x.table === table && x.column === column)!;
    // The owner email (protects the owner's throttle rows): a copy holding another address is what is read.
    const emailCopy = await encryptForField(keys, f('users', 'email'), { rowId: s.userId, ownerId: s.userId, recordVersion: null }, 'copy-owner@example.test');
    await s.db.run('UPDATE users SET email_ct = ?', [emailCopy]);
    expect(await getOwnerEmail(s.db)).toBe('copy-owner@example.test');
    // The credential reference withdrawn on disconnect is the one in the copy, not the plaintext column's.
    const conn = (await s.db.first<{ id: string; credential_ref: string }>("SELECT id, credential_ref FROM integration_connections WHERE status = 'connected'"))!;
    await s.db.run("INSERT INTO integration_mock_credentials (ref, provider, issued_at, expires_at) VALUES ('mock-credential:from-copy', 'mock_calendar', ?, '2999-01-01T00:00:00.000Z')", [s.clock.now().toISOString()]);
    const refCopy = await encryptForField(keys, f('integration_connections', 'credential_ref'), { rowId: conn.id, ownerId: s.userId, recordVersion: null }, 'mock-credential:from-copy');
    await s.db.run('UPDATE integration_connections SET credential_ref_ct = ? WHERE id = ?', [refCopy, conn.id]);
    expect((await s.json('POST', '/integrations/mock_calendar/disconnect')).status).toBe(200);
    const withdrawn = await s.db.all<{ ref: string }>('SELECT ref FROM integration_mock_credentials WHERE invalidated_at IS NOT NULL ORDER BY ref');
    expect(withdrawn.map((w) => w.ref)).toContain('mock-credential:from-copy');
    expect(withdrawn.map((w) => w.ref)).not.toContain(conn.credential_ref);
  });

  it('encrypted reads read only and never advance the state', async () => {
    const { s, ids } = await verifiedWithBaseline();
    const tables = ['memories', 'memory_versions', 'life_entities', 'life_links', 'integration_records', 'action_requests', 'encryption_state', 'encryption_backfill_progress'];
    const before = await Promise.all(tables.map((t) => s.db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
    await snapshot(s, ids);
    await getMemory(s.vctx(), ids['blood']!);
    expect(await Promise.all(tables.map((t) => s.db.all(`SELECT * FROM ${t} ORDER BY rowid`)))).toEqual(before);
  });
});
