// F10.12 Stage A: plaintext-independent identity, additive only (migration 0023). Synthetic data and synthetic keys
// only; no network. Plaintext, its indexes and every existing protection trigger stay as they are and stay
// authoritative; these tests prove the keyed equivalents beside them.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionResponseSchema, emailSchema, errorResponseSchema, importResultSchema, importedRecordsResponseSchema, type ActionInfo } from '@assistant/shared';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { claimRequest, requestHash, requestInput } from '../src/assistant/exchange-requests';
import { renameConversation } from '../src/assistant/conversations';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { sealerFor } from '../src/crypto/dual-write';
import { catchUpKeyedHashes, encryptionState, rollbackBackfill, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { claimExecution, payloadHash, runClaimed } from '../src/control/actions';
import { actionPayloadMacMatches, exchangeRequestMacMatches } from '../src/crypto/keyed-lookup';
import { addKeyVersion, initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { collectEvidence } from '../src/journal/evidence';
import { CSRF_HEADERS, BOOTSTRAP, MIGRATIONS_DIR, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-04T12:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.12 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

/** The owner's app; `encrypted`: keys initialised and encrypted storage backfilled and verified (keyed paths on). */
async function setup(options: { encrypted?: boolean } = {}) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, env: { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const wk = await importServerWrappingKey('w1', secret);
  const rk = generateRecoveryKey();
  const kctx = () => ({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [wk] });
  let keys = await initialiseKeyHierarchy(kctx(), rk);
  const bctx = (db: Database = app.db) => ({ db, auditKeys, userId, now: clock.now() });
  /** plaintext -> backfilling -> verified (backfill, then a clean verification). */
  const encrypt = async () => {
    await startBackfill(bctx(), keys);
    await runBackfill(bctx(), keys);
    const report = await verifyBackfill(bctx(), keys);
    expect(report.ok, JSON.stringify(report.hashes.filter((h) => h.missing.length + h.mismatched.length + h.unexpected.length > 0))).toBe(true);
    expect((await encryptionState(app.db)).state).toBe('verified');
  };
  const rotate = async () => {
    await addKeyVersion(kctx(), 'ik', rk);
    keys = await loadKeyHierarchy(kctx());
  };
  if (options.encrypted) await encrypt();
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const signIn = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(res.status).toBe(200);
    token = sessionTokenOf(res)!;
  };
  const grant = async (capability: string, resource = 'preferences') => expect((await api('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  return { ...app, clock, userId, auditKeys, keys: () => keys, bctx, encrypt, rotate, api, json, signIn, grant };
}
type S = Awaited<ReturnType<typeof setup>>;

const actionOf = async (res: Response, status = 200): Promise<ActionInfo> => {
  expect(res.status).toBe(status);
  return actionResponseSchema.parse(await res.json()).action;
};
const errorCode = async (res: Response) => errorResponseSchema.parse(await res.json()).error.code;
const prefs = async (db: Database) => (await db.all<{ text: string }>('SELECT text FROM user_preferences ORDER BY created_at')).map((r) => r.text);

/** A prepared and submitted "add preference" action (awaiting approval), with prepare and execute granted. */
async function awaiting(s: S, text = 'Synthetic: use metric units.') {
  await s.grant('prepare');
  await s.grant('execute');
  const proposed = await actionOf(await s.api('POST', '/actions', { type: 'preference.add', payload: { text } }), 201);
  return actionOf(await s.api('POST', `/actions/${proposed.id}/submit`));
}
const actionRow = (s: S, id: string) =>
  s.db.first<{ status: string; payload_hash: string; payload_mac: string | null; approval_token: string | null; approval_id: string | null }>(
    'SELECT status, payload_hash, payload_mac, approval_token, approval_id FROM action_requests WHERE id = ?',
    [id],
  );

/** A migrations directory holding every migration before `before` (to build a database as it was before 0023). */
function migrationsBefore(before: string) {
  const dir = mkdtempSync(join(tmpdir(), 'evie-f1012-mig-'));
  temps.push(dir);
  for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith('.sql') && f < before) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  return {
    dir,
    add: (file: string) => copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file)),
  };
}
const M23 = '0023_keyed_identity_stage_a.sql';
const schemaOf = async (db: Database) => db.all<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");

// ---- migration 0023 -------------------------------------------------------------------------------------------------

describe('F10.12 migration 0023: additive, with a precise duplicate preflight', () => {
  it('changes no existing table, index or trigger, rewrites no data, and gives only approvable actions a token', async () => {
    // A database as it was before 0023, with data: an action awaiting approval and an approved one.
    const m = migrationsBefore('0023');
    const dbPath = join(m.dir, 'db.sqlite');
    const s = await (async () => {
      let t = START;
      const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
      const db = SqliteDatabase.open(dbPath);
      migrateSqlite(db, m.dir);
      const app = createTestApp({ migrate: false, overrides: { now: clock.now, db } });
      return { app, db, call: client(app.app, await registerOwner(app.app)) };
    })();
    for (const capability of ['prepare', 'execute']) expect((await s.call('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
    // The rows as the pre-0023 application wrote them (it is no longer in this tree, so they are written in SQL through
    // the same lifecycle rules): one action awaiting approval, one approved and not yet executed.
    const lineage = (await s.db.first<{ lineage_id: string }>('SELECT lineage_id FROM sessions'))!.lineage_id;
    const owner = (await s.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
    const execute = (await s.db.first<{ id: string; version: number }>("SELECT id, version FROM owner_permissions WHERE capability = 'execute'"))!;
    const ts = new Date(START).toISOString();
    const far = new Date(START + DAY).toISOString();
    const ids: string[] = [];
    for (const text of ['Synthetic: awaiting.', 'Synthetic: approved.']) {
      const id = crypto.randomUUID();
      const payload = { text };
      const hash = await payloadHash('preference.add', 'preferences', payload);
      await s.db.run("INSERT INTO action_requests (id, user_id, type, resource, origin, status, payload, payload_hash, summary, revision, created_at, updated_at, expires_at) VALUES (?, ?, 'preference.add', 'preferences', 'owner', 'proposed', ?, ?, 'Synthetic summary', 1, ?, ?, ?)", [id, owner, JSON.stringify(payload), hash, ts, ts, far]);
      await s.db.run("UPDATE action_requests SET status = 'prepared', revision = 2 WHERE id = ?", [id]);
      await s.db.run("UPDATE action_requests SET status = 'awaiting_approval', revision = 3 WHERE id = ?", [id]);
      if (text.includes('approved')) {
        const approvalId = crypto.randomUUID();
        await s.db.run("INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, permissions, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [approvalId, id, owner, lineage, hash, JSON.stringify([{ id: execute.id, version: execute.version, capability: 'execute', resource: 'preferences' }]), ts, far]);
        await s.db.run("UPDATE action_requests SET status = 'approved', approval_id = ?, revision = 4 WHERE id = ?", [approvalId, id]);
      }
      ids.push(id);
    }
    const before = await schemaOf(s.db);
    const dataBefore = await s.db.all('SELECT * FROM action_requests ORDER BY id');
    const auditBefore = await s.db.all('SELECT * FROM audit_logs ORDER BY chain_seq');
    m.add(M23);
    expect(migrateSqlite(s.db, m.dir).applied).toEqual([M23]);
    const after = await schemaOf(s.db);
    // Every object that existed is byte-identical except action_requests (ALTER TABLE ADD COLUMN approval_token).
    for (const o of before) {
      const now = after.find((x) => x.type === o.type && x.name === o.name);
      if (o.name === 'action_requests' && o.type === 'table') expect(now!.sql).toBe(`${o.sql!.slice(0, -1)}, approval_token TEXT\n  CHECK (approval_token IS NULL OR (length(approval_token) = 64 AND approval_token NOT GLOB '*[^0-9a-f]*')))`);
      else expect(now, `${o.type} ${o.name}`).toEqual(o);
    }
    expect(after.filter((x) => !before.some((o) => o.name === x.name)).map((x) => `${x.type}:${x.name}`).sort()).toEqual([
      'index:idx_action_requests_approval_token', 'index:idx_integration_records_current_mac', 'index:idx_integration_records_identity_mac', 'index:idx_integration_records_version_mac', 'index:idx_memories_key_mac',
      'trigger:action_approvals_mac_insert', 'trigger:action_approvals_mac_update', 'trigger:action_requests_keyed_hash_insert', 'trigger:action_requests_keyed_hash_update', 'trigger:action_requests_mac_binding',
      'trigger:action_requests_token_insert', 'trigger:action_requests_token_update', 'trigger:exchange_requests_keyed_hash_insert', 'trigger:exchange_requests_keyed_hash_update',
    ]);
    // No temporary object survives; every original value and the audit chain are unchanged.
    expect(await s.db.all("SELECT name FROM sqlite_temp_master")).toEqual([]);
    const dataAfter = await s.db.all<Record<string, unknown>>('SELECT * FROM action_requests ORDER BY id');
    expect(dataAfter.map(({ approval_token: _t, ...rest }) => rest)).toEqual(dataBefore);
    expect(await s.db.all('SELECT * FROM audit_logs ORDER BY chain_seq')).toEqual(auditBefore);
    expect((await verifyAuditChain(s.db, s.app.services.config.auditKeys)).status).toBe('verified');
    // The awaiting action got a fresh token; the approved one keeps its approval (and needs none).
    const [awaitingRow, approvedRow] = await Promise.all(ids.map((id) => s.db.first<{ status: string; approval_token: string | null; approval_id: string | null }>('SELECT status, approval_token, approval_id FROM action_requests WHERE id = ?', [id])));
    expect(awaitingRow).toMatchObject({ status: 'awaiting_approval', approval_token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(approvedRow).toMatchObject({ status: 'approved', approval_token: null });
    // The existing approval is still valid: it executes.
    const executed = (await (await s.call('POST', `/actions/${ids[1]}/execute`, { approvalId: approvedRow!.approval_id })).json()) as { action: { status: string } };
    expect(executed.action.status).toBe('completed');
    expect(await prefs(s.db)).toEqual(['Synthetic: approved.']);
    // And the awaiting one is approved by its new token.
    const listed = (await (await s.call('GET', `/actions/${ids[0]}`)).json()) as { action: ActionInfo };
    expect(listed.action.approvalToken).toBe(awaitingRow!.approval_token);
    expect((await s.call('POST', `/actions/${ids[0]}/approve`, { approvalToken: listed.action.approvalToken })).status).toBe(200);
  });

  /** A pre-0023 database in state 'backfilling' whose keyed-hash rules were removed, so damaged rows can be planted. */
  async function damaged(plant: (db: SqliteDatabase) => Promise<void>) {
    const m = migrationsBefore('0023');
    const db = SqliteDatabase.open(':memory:');
    migrateSqlite(db, m.dir);
    // (Damage planted directly: every rule on these tables removed, foreign keys off. Only the preflight is under test.)
    await db.run('PRAGMA foreign_keys = OFF');
    for (const t of await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('users', 'memories', 'integration_records')")) await db.run(`DROP TRIGGER ${t.name}`);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u1', 'one@example.test', 'One', 'x')");
    await plant(db);
    const snapshot = await db.all('SELECT * FROM users UNION ALL SELECT id, user_id, status, 1, 1, 1, 1, 1, 1, 1 FROM memories');
    m.add(M23);
    let message = '';
    try {
      migrateSqlite(db, m.dir);
    } catch (error) {
      message = (error as Error).message;
    }
    // Refused as a whole: not recorded, no new object, no temporary object, nothing changed.
    expect(await db.all("SELECT name FROM _migrations WHERE name = ?", [M23])).toEqual([]);
    expect(await db.all("SELECT name FROM sqlite_master WHERE name IN ('idx_memories_key_mac', 'action_requests_token_insert')")).toEqual([]);
    expect(await db.all("SELECT name FROM sqlite_temp_master")).toEqual([]);
    expect(await db.all("SELECT name FROM pragma_table_info('action_requests') WHERE name = 'approval_token'")).toEqual([]);
    expect(await db.all('SELECT * FROM users UNION ALL SELECT id, user_id, status, 1, 1, 1, 1, 1, 1, 1 FROM memories')).toEqual(snapshot);
    return message;
  }
  const mac = (n: string, version = 'ik1') => `hmac:v1:${version}:${n.repeat(64).slice(0, 64)}`;
  const record = (id: string, externalId: string, extIdMac: string | null, contentMac: string | null, status = 'available', hash = 'c'.repeat(64)) =>
    `INSERT INTO integration_records (id, user_id, connection_id, provider, scope, external_id, kind, title, body, retrieved_at, status, content_hash, screening, created_at, updated_at, external_id_mac, content_mac)
     VALUES ('${id}', 'u1', 'conn', 'mock_calendar', 'events', '${externalId}', 'event', 'Synthetic', '', 't', '${status}', '${hash}', 'clean', 't', 't', ${extIdMac === null ? 'NULL' : `'${extIdMac}'`}, ${contentMac === null ? 'NULL' : `'${contentMac}'`})`;

  it('refuses a stored email that is not ASCII NOCASE-canonical, naming row ids only', async () => {
    for (const email of ['Upper@example.test', 'café@example.test']) {
      const message = await damaged(async (db) => {
        await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u2', ?, 'Two', 'x')", [email]);
      });
      expect(message).toBe('Migration 0023_keyed_identity_stage_a.sql failed: f10.12_preflight_refused: users.email not ASCII NOCASE-canonical: rows u2');
      expect(message).not.toContain(email.split('@')[0]!);
    }
  });

  it('refuses keyed integration identities that are duplicated or disagree with their plaintext', async () => {
    await db0();
    async function db0() {
      // Two current items with different external ids but the same keyed identity (the keyed index would refuse).
      expect(await damaged(async (db) => {
        await db.run(record('r1', 'cal-1', mac('a'), mac('b')));
        await db.run(record('r2', 'cal-2', mac('a'), mac('c'), 'available', 'd'.repeat(64)));
      })).toMatch(/integration_records keyed current identity duplicated: owner u1 rows r1,r2; integration_records\.external_id_mac shared by different identities: owner u1 rows r1,r2$/);
    }
    // One item hashed twice differently under the same key version (a wrong hash).
    expect(await damaged(async (db) => {
      await db.run(record('r1', 'cal-1', mac('a'), mac('b'), 'superseded'));
      await db.run(record('r2', 'cal-1', mac('e'), mac('c'), 'available', 'd'.repeat(64)));
    })).toMatch(/external_id_mac differs for one identity and key version: owner u1 rows r1,r2/);
    // ...but under two key versions (a rotation in progress) that is expected and accepted.
    const m = migrationsBefore('0023');
    const ok = SqliteDatabase.open(':memory:');
    migrateSqlite(ok, m.dir);
    await ok.run('PRAGMA foreign_keys = OFF');
    for (const t of await ok.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('users', 'integration_records')")) await ok.run(`DROP TRIGGER ${t.name}`);
    await ok.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u1', 'one@example.test', 'One', 'x')");
    await ok.run(record('r1', 'cal-1', mac('a', 'ik1'), mac('b', 'ik1'), 'superseded'));
    await ok.run(record('r2', 'cal-1', mac('e', 'ik2'), mac('c', 'ik2'), 'available', 'd'.repeat(64)));
    m.add(M23);
    expect(migrateSqlite(ok, m.dir).applied).toEqual([M23]);
    // Content hashes: one mac for two different contents.
    expect(await damaged(async (db) => {
      await db.run(record('r1', 'cal-1', mac('a'), mac('b')));
      await db.run(record('r2', 'cal-2', mac('e'), mac('b'), 'available', 'd'.repeat(64)));
    })).toMatch(/integration_records\.content_mac shared by different content: owner u1 rows r1,r2/);
  });

  it('refuses memory keyed hashes that disagree with their plaintext', async () => {
    const memory = (id: string, subject: string, subjectMac: string, attributeMac: string | null = null) =>
      `INSERT INTO memories (id, user_id, kind, content, search_text, subject, attribute, status, version, created_at, updated_at, subject_mac, attribute_mac, content_mac)
       VALUES ('${id}', 'u1', 'fact', 'synthetic', 'synthetic', '${subject}', 'colour', 'active', 1, 't', 't', '${subjectMac}', ${attributeMac === null ? `'${mac('f')}'` : `'${attributeMac}'`}, '${mac('9')}')`;
    expect(await damaged(async (db) => {
      await db.run(memory('m1', 'car', mac('1')));
      await db.run(memory('m2', 'boat', mac('1')));
    })).toMatch(/memories\.subject_mac shared by different subjects: owner u1 rows m1,m2/);
    expect(await damaged(async (db) => {
      await db.run(memory('m1', 'car', mac('1')));
      await db.run(memory('m2', 'car', mac('2')));
    })).toMatch(/memories\.subject_mac differs for one subject and key version: owner u1 rows m1,m2/);
  });
});

// ---- email.v1 and sign-in -----------------------------------------------------------------------------------------

describe('F10.12 email: ASCII-only case folding, exactly as SQLite NOCASE', () => {
  it('folds ASCII only; an address that Unicode lower-casing would turn into ASCII is refused', () => {
    expect(emailSchema.parse('  Owner@Example.TEST ')).toBe('owner@example.test');
    for (const raw of ['Kate@example.test', 'café@example.test', 'İnfo@example.test']) expect(emailSchema.safeParse(raw).success, raw).toBe(false);
    // NOCASE agrees with the canonical form for every ASCII letter.
    const db = SqliteDatabase.open(':memory:');
    for (let c = 0x20; c < 0x7f; c++) {
      const ch = String.fromCharCode(c);
      const nocase = db.raw.prepare('SELECT ? = ? COLLATE NOCASE AS eq').get(ch, ch.toLowerCase()) as { eq: number };
      expect(nocase.eq === 1, ch).toBe(true);
    }
    expect((db.raw.prepare("SELECT 'K' = 'k' COLLATE NOCASE AS eq").get() as { eq: number }).eq).toBe(0);
  });

  it('sign-in is case-insensitive in plaintext and encrypted modes; concurrent duplicate registration lets exactly one in', async () => {
    for (const encrypted of [false, true]) {
      const s = await setup({ encrypted });
      for (const email of ['owner@example.test', 'OWNER@Example.Test', '  Owner@EXAMPLE.test']) {
        const res = await s.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email, password: PASSWORD }) });
        expect(res.status, `${encrypted} ${email}`).toBe(200);
      }
      const kelvin = await s.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.tesK'.replace('K', 't').replace('owner', 'Kowner'), password: PASSWORD }) });
      expect(kelvin.status).not.toBe(200);
      // In the database: a NOCASE-equal second address is refused by users.email, and (encrypted) its lookup hash
      // equals the owner's, so idx_users_email_lookup refuses it as well.
      const sealer = await sealerFor(s.db, s.userId);
      const lookup = await sealer.hash('users', 'email_lookup', { email: 'owner@example.test' });
      expect(lookup === null).toBe(!encrypted);
      await expect(s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('dup', 'OWNER@example.test', 'D', 'x')")).rejects.toThrow(/UNIQUE|dual_write|keyed_hash/);
      if (encrypted) {
        expect(await s.db.first('SELECT email_lookup FROM users WHERE id = ?', [s.userId])).toEqual({ email_lookup: lookup });
      }
    }
    // Concurrent registrations (different case) on a fresh server: exactly one owner.
    const app = createTestApp();
    const register = (email: string) =>
      app.app.request('/api/v1/auth/register', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP }) });
    const results = await Promise.all([register('race@example.test'), register('RACE@Example.Test'), register('race@EXAMPLE.test')]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await app.db.all('SELECT email FROM users')).toEqual([{ email: 'race@example.test' }]);
  });
});

// ---- approval tokens ----------------------------------------------------------------------------------------------

describe('F10.12 approval tokens: opaque, random, single use, with a transition release for the payload hash', () => {
  for (const encrypted of [false, true]) {
    it(`approves by token, consumes it, and refuses reuse, a stale or wrong token, and a malformed request (${encrypted ? 'encrypted' : 'plaintext'})`, async () => {
      const s = await setup({ encrypted });
      const a = await awaiting(s);
      expect(a.approvalToken).toMatch(/^[0-9a-f]{64}$/);
      expect(a.approvalToken).not.toBe(a.payloadHash);
      // Malformed: neither, both, or a non-token.
      for (const body of [{}, { approvalToken: a.approvalToken, payloadHash: a.payloadHash }, { approvalToken: 'x' }, { approvalToken: a.approvalToken!.toUpperCase() }]) {
        expect((await s.api('POST', `/actions/${a.id}/approve`, body)).status, JSON.stringify(body)).toBe(400);
      }
      // A wrong token.
      const wrong = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: 'a'.repeat(64) });
      expect(wrong.status).toBe(409);
      expect(await errorCode(wrong)).toBe('payload_changed');
      // A stale token: the payload changed (a new revision, a new token).
      const changed = await actionOf(await s.api('PUT', `/actions/${a.id}/payload`, { payload: { text: 'Synthetic: use imperial units.' } }));
      expect(changed.approvalToken).toBeNull(); // only an action awaiting approval shows it
      const resubmitted = await actionOf(await s.api('POST', `/actions/${a.id}/submit`));
      expect(resubmitted.approvalToken).toMatch(/^[0-9a-f]{64}$/);
      expect(resubmitted.approvalToken).not.toBe(a.approvalToken);
      const stale = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken });
      expect(stale.status).toBe(409);
      expect(await errorCode(stale)).toBe('payload_changed');
      expect((await actionRow(s, a.id))!.status).toBe('awaiting_approval');
      // The current token approves, once: it is consumed in the approving statement.
      const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: resubmitted.approvalToken }));
      expect(approved).toMatchObject({ status: 'approved', approvalToken: null });
      expect((await actionRow(s, a.id))!.approval_token).toBeNull();
      const reuse = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: resubmitted.approvalToken });
      expect(reuse.status).toBe(409);
      // A token never approves another action.
      const other = await awaiting(s, 'Synthetic: other.');
      expect((await s.api('POST', `/actions/${other.id}/approve`, { approvalToken: resubmitted.approvalToken })).status).toBe(409);
      expect((await s.api('POST', `/actions/${other.id}/approve`, { approvalToken: a.approvalToken })).status).toBe(409);
      // It executes; only the approved payload ran.
      const done = await actionOf(await s.api('POST', `/actions/${a.id}/execute`, { approvalId: approved.approval!.id }));
      expect(done.status).toBe('completed');
      expect(await prefs(s.db)).toEqual(['Synthetic: use imperial units.']);
      expect((await verifyAuditChain(s.db, s.auditKeys)).status).toBe('verified');
    });
  }

  it('transition release: the payload hash still approves (and consumes the token); a stale hash does not', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    expect((await s.api('POST', `/actions/${a.id}/approve`, { payloadHash: 'f'.repeat(64) })).status).toBe(409);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { payloadHash: a.payloadHash }));
    expect(approved.status).toBe('approved');
    expect((await actionRow(s, a.id))!.approval_token).toBeNull();
    expect((await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken })).status).toBe(409);
    const audit = await s.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'action.approved'");
    expect(JSON.parse(audit!.metadata)).toMatchObject({ binding: 'payload_hash' });
  });

  it('concurrent approvals with one token: exactly one succeeds, one approval row exists', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const results = await Promise.all(Array.from({ length: 4 }, () => s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(await s.db.all('SELECT id FROM action_approvals WHERE action_id = ?', [a.id])).toHaveLength(1);
    // Token and legacy hash racing each other: still one.
    const b = await awaiting(s, 'Synthetic: raced.');
    const mixed = await Promise.all([s.api('POST', `/actions/${b.id}/approve`, { approvalToken: b.approvalToken }), s.api('POST', `/actions/${b.id}/approve`, { payloadHash: b.payloadHash })]);
    expect(mixed.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('the database enforces the token rules: always present to approve, new with every payload, consumed by approval', async () => {
    const s = await setup();
    const a = await awaiting(s);
    const ts = new Date(START).toISOString();
    await expect(s.db.run("INSERT INTO action_requests (id, user_id, type, resource, origin, status, payload, payload_hash, summary, revision, created_at, updated_at, expires_at) VALUES ('z', ?, 'preference.add', 'preferences', 'owner', 'proposed', '{}', ?, 's', 1, ?, ?, ?)", [s.userId, 'a'.repeat(64), ts, ts, ts])).rejects.toThrow(/invalid_approval_token/);
    await expect(s.db.run('UPDATE action_requests SET approval_token = NULL WHERE id = ?', [a.id])).rejects.toThrow(/invalid_approval_token/);
    await expect(s.db.run('UPDATE action_requests SET approval_token = ? WHERE id = ?', ['d'.repeat(64), a.id])).rejects.toThrow(/invalid_approval_token/);
    await expect(s.db.run("INSERT INTO action_requests (id, user_id, type, resource, origin, status, payload, payload_hash, summary, revision, created_at, updated_at, expires_at, approval_token) VALUES ('z', ?, 'preference.add', 'preferences', 'owner', 'proposed', '{}', ?, 's', 1, ?, ?, ?, ?)", [s.userId, 'a'.repeat(64), ts, ts, ts, 'D'.repeat(64)])).rejects.toThrow(/CHECK/);
    // A payload change in 'prepared' must bring a new token.
    await s.api('POST', `/actions/${a.id}/cancel`);
    const b = await actionOf(await s.api('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic: b.' } }), 201);
    await expect(s.db.run("UPDATE action_requests SET payload = '{\"text\":\"x\"}', payload_hash = ?, revision = revision + 1 WHERE id = ?", ['e'.repeat(64), b.id])).rejects.toThrow(/invalid_approval_token/);
    // An action can never await approval without a token (here: approved, then moved back without a new one).
    const d = await awaiting(s, 'Synthetic: d.');
    await actionOf(await s.api('POST', `/actions/${d.id}/approve`, { approvalToken: d.approvalToken }));
    await s.db.run("UPDATE action_requests SET status = 'prepared', approval_id = NULL, revision = revision + 1 WHERE id = ?", [d.id]);
    await expect(s.db.run("UPDATE action_requests SET status = 'awaiting_approval', revision = revision + 1 WHERE id = ?", [d.id])).rejects.toThrow(/invalid_approval_token/);
    // Tokens are unique.
    const c = await actionOf(await s.api('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic: c.' } }), 201);
    const bToken = (await actionRow(s, b.id))!.approval_token;
    await expect(s.db.run("UPDATE action_requests SET status = 'awaiting_approval', approval_token = ?, revision = revision + 1 WHERE id = ?", [bToken, c.id])).rejects.toThrow(/UNIQUE/);
  });
});

// ---- keyed payload binding ----------------------------------------------------------------------------------------

describe('F10.12 payload_mac: the approval binding, re-checked before approval and before execution', () => {
  it('is kept with every payload, copied to the approval, never sent to the browser, and named in new audit entries', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const row = (await actionRow(s, a.id))!;
    expect(row.payload_mac).toMatch(/^hmac:v1:ik1:[0-9a-f]{64}$/);
    const payload = (await s.db.first<{ payload: string; type: string; resource: string }>('SELECT payload, type, resource FROM action_requests WHERE id = ?', [a.id]))!;
    expect(await actionPayloadMacMatches(s.keys(), s.userId, payload, row.payload_mac!)).toBe(true);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    expect(await s.db.first('SELECT payload_mac FROM action_approvals WHERE id = ?', [approved.approval!.id])).toEqual({ payload_mac: row.payload_mac });
    // Never in a response.
    const all = JSON.stringify([await (await s.api('GET', '/actions')).json(), await (await s.api('GET', `/actions/${a.id}`)).json()]);
    expect(all).not.toContain(row.payload_mac!.slice(-64));
    expect(all).not.toMatch(/payload_?mac/i);
    // New audit entries name the keyed hash (not the unkeyed one) while it exists.
    for (const event of ['action.proposed', 'action.approved']) {
      const md = JSON.parse((await s.db.first<{ metadata: string }>('SELECT metadata FROM audit_logs WHERE event = ? AND entity_id = ?', [event, a.id]))!.metadata) as Record<string, unknown>;
      expect(md['payloadMac'], event).toBe(row.payload_mac);
      expect(md, event).not.toHaveProperty('payloadHash');
    }
    // Plaintext mode: no keyed hash anywhere; the unkeyed hash is named, as before.
    const p = await setup();
    const pa = await awaiting(p);
    expect((await actionRow(p, pa.id))!.payload_mac).toBeNull();
    const md = JSON.parse((await p.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'action.proposed'"))!.metadata) as Record<string, unknown>;
    expect(md).toMatchObject({ payloadHash: pa.payloadHash });
  });

  it('execution re-verifies the payload against its keyed hash: a forged or mismatched hash runs nothing', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    const forged = `hmac:v1:ik1:${'0'.repeat(64)}`;
    // 1. The action's hash replaced (a "re-key" the database allows): the approval no longer matches it.
    const original = (await actionRow(s, a.id))!.payload_mac;
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [forged, a.id]);
    const r1 = await s.api('POST', `/actions/${a.id}/execute`, { approvalId: approved.approval!.id });
    expect(r1.status).toBe(409);
    expect(await errorCode(r1)).toBe('action_not_executable');
    // 2. Both replaced consistently: the server recomputes from the stored payload and refuses.
    await s.db.run('UPDATE action_approvals SET payload_mac = ? WHERE id = ?', [forged, approved.approval!.id]);
    const r2 = await s.api('POST', `/actions/${a.id}/execute`, { approvalId: approved.approval!.id });
    expect(r2.status).toBe(409);
    expect(await prefs(s.db)).toEqual([]);
    expect((await actionRow(s, a.id))!.status).toBe('approved');
    // Restored to the true hash: it runs.
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [original, a.id]);
    await s.db.run('UPDATE action_approvals SET payload_mac = ? WHERE id = ?', [original, approved.approval!.id]);
    expect((await actionOf(await s.api('POST', `/actions/${a.id}/execute`, { approvalId: approved.approval!.id }))).status).toBe('completed');
  });

  it('approval re-verifies too: a forged payload_mac makes the action unapprovable', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'1'.repeat(64)}`, a.id]);
    const res = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('action_not_approvable');
    expect((await actionRow(s, a.id))).toMatchObject({ status: 'awaiting_approval', approval_token: a.approvalToken });
  });

  it('while encrypted reads are on, an action without its keyed hash is never approved', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    await s.db.run('UPDATE action_requests SET payload_mac = NULL WHERE id = ?', [a.id]); // (a clear the rules allow)
    const res = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('action_not_approvable');
  });

  it('plaintext mode: the stored payload is re-checked against its unkeyed hash before approval', async () => {
    const s = await setup();
    await s.grant('prepare');
    await s.grant('execute');
    const a = await actionOf(await s.api('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic: real.' } }), 201);
    // A stored hash that is not the payload's (written through the rules: new revision, new token).
    await s.db.run('UPDATE action_requests SET payload_hash = ?, approval_token = ?, revision = revision + 1 WHERE id = ?', ['0'.repeat(64), '5'.repeat(64), a.id]);
    const submitted = await actionOf(await s.api('POST', `/actions/${a.id}/submit`));
    const res = await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: submitted.approvalToken });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('action_not_approvable');
  });

  it('upgrade: a database verified before payload_mac existed is caught up (missing hashes only, state unchanged)', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const b = await awaiting(s, 'Synthetic: approved before the upgrade.');
    const approved = await actionOf(await s.api('POST', `/actions/${b.id}/approve`, { approvalToken: b.approvalToken }));
    const macs = await s.db.all('SELECT id, payload_mac FROM action_requests ORDER BY id');
    // As written before migration 0023: no keyed payload hash anywhere (clearing is what the rules allow).
    await s.db.run('UPDATE action_approvals SET payload_mac = NULL');
    await s.db.run('UPDATE action_requests SET payload_mac = NULL');
    expect((await verifyBackfill(s.bctx(), s.keys(), { promote: false })).hashes.find((h) => h.table === 'action_requests')!.missing.sort()).toEqual([a.id, b.id].sort());
    // Fail closed meanwhile: no approval and no execution without the keyed binding.
    expect(await errorCode(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }))).toBe('action_not_approvable');
    expect((await s.api('POST', `/actions/${b.id}/execute`, { approvalId: approved.approval!.id })).status).toBe(409);
    expect(await prefs(s.db)).toEqual([]);
    const plain = await s.db.all('SELECT id, payload, payload_ct, payload_hash, summary, summary_ct, approval_token, revision FROM action_requests ORDER BY id');
    const caught = await catchUpKeyedHashes(s.bctx(), s.keys());
    expect(caught).toEqual({ filled: 3, columns: { 'action_requests.payload_mac': 2, 'action_approvals.payload_mac': 1 } });
    expect(await s.db.all('SELECT id, payload_mac FROM action_requests ORDER BY id')).toEqual(macs);
    expect(await s.db.all('SELECT id, payload, payload_ct, payload_hash, summary, summary_ct, approval_token, revision FROM action_requests ORDER BY id')).toEqual(plain);
    expect((await encryptionState(s.db)).state).toBe('verified');
    expect((await verifyBackfill(s.bctx(), s.keys(), { promote: false })).ok).toBe(true);
    // Idempotent; audited with counts only.
    expect(await catchUpKeyedHashes(s.bctx(), s.keys())).toEqual({ filled: 0, columns: {} });
    expect(JSON.parse((await s.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'encryption.keyed_hashes_caught_up'"))!.metadata)).toEqual({ filled: 3, columns: caught.columns, state: 'verified' });
    // Both work again: the earlier approval is valid.
    expect((await actionOf(await s.api('POST', `/actions/${b.id}/execute`, { approvalId: approved.approval!.id }))).status).toBe('completed');
    expect((await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken })).status).toBe(200);
    // Refused in plaintext.
    await rollbackBackfill(s.bctx());
    await expect(catchUpKeyedHashes(s.bctx(), s.keys())).rejects.toThrow(/not_backfilling/);
    expect((await verifyAuditChain(s.db, s.auditKeys)).status).toBe('verified');
  });

  it('catch-up stops (writes nothing) on a non-canonical email, as the backfill does', async () => {
    const s = await setup({ encrypted: true });
    for (const t of ['users_keyed_hash_update', 'users_dual_write_update']) await s.db.run(`DROP TRIGGER ${t}`); // damage planted directly
    await s.db.run("UPDATE users SET email = 'Owner@Example.test', email_lookup = NULL");
    await expect(catchUpKeyedHashes(s.bctx(), s.keys())).rejects.toMatchObject({ code: 'non_canonical_value', table: 'users', column: 'email_lookup' });
    expect(await s.db.first('SELECT email_lookup FROM users')).toEqual({ email_lookup: null });
  });

  it('immediately before the effect the binding is checked once more: tampering after the claim runs nothing', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    const lineage = (await s.db.first<{ session_lineage: string }>('SELECT session_lineage FROM action_approvals WHERE id = ?', [approved.approval!.id]))!.session_lineage;
    const ctx = { db: s.db, auditKeys: s.auditKeys, userId: s.userId, now: s.clock.now(), policy: s.services.config.actions };
    await claimExecution(ctx, a.id, { approvalId: approved.approval!.id, sessionLineage: lineage });
    expect((await actionRow(s, a.id))!.status).toBe('executing');
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'4'.repeat(64)}`, a.id]);
    const after = await runClaimed(ctx, a.id);
    expect(after).toMatchObject({ status: 'failed', errorCode: 'payload_binding_failed' });
    expect(await prefs(s.db)).toEqual([]);
  });

  it('the database binds approvals to the action hash', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const ts = new Date(START).toISOString();
    const row = (await actionRow(s, a.id))!;
    await expect(s.db.run("INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, payload_mac, permissions, created_at, expires_at) VALUES ('p1', ?, ?, 'l', ?, ?, '[]', ?, ?)", [a.id, s.userId, row.payload_hash, `hmac:v1:ik1:${'2'.repeat(64)}`, ts, ts])).rejects.toThrow(/invalid_approval/);
    await expect(s.db.run("INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, payload_mac, permissions, created_at, expires_at) VALUES ('p1', ?, ?, 'l', ?, NULL, '[]', ?, ?)", [a.id, s.userId, row.payload_hash, ts, ts])).rejects.toThrow(/invalid_approval/);
    // An approval with the right hash, attached by hand without consuming...; with a NULL hash it cannot approve.
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    await expect(s.db.run('UPDATE action_approvals SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'3'.repeat(64)}`, approved.approval!.id])).rejects.toThrow(/invalid_approval/);
    // In SQL, approving needs (a) the token consumed and (b) an approval carrying the action's CURRENT keyed hash.
    const c = await awaiting(s, 'Synthetic: raw approval.');
    const cRow = (await actionRow(s, c.id))!;
    const lineage = 'l';
    const execute = (await s.db.first<{ id: string; version: number }>("SELECT id, version FROM owner_permissions WHERE capability = 'execute'"))!;
    await s.db.run("INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, payload_mac, permissions, created_at, expires_at) VALUES ('p2', ?, ?, ?, ?, ?, ?, ?, ?)", [c.id, s.userId, lineage, cRow.payload_hash, cRow.payload_mac, JSON.stringify([execute]), ts, new Date(START + DAY).toISOString()]);
    await expect(s.db.run("UPDATE action_requests SET status = 'approved', approval_id = 'p2', revision = revision + 1 WHERE id = ?", [c.id])).rejects.toThrow(/invalid_approval_token/);
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'6'.repeat(64)}`, c.id]); // a re-key the rules allow
    await expect(s.db.run("UPDATE action_requests SET status = 'approved', approval_id = 'p2', approval_token = NULL, revision = revision + 1 WHERE id = ?", [c.id])).rejects.toThrow(/invalid_transition/);
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [cRow.payload_mac, c.id]);
    await s.db.run("UPDATE action_requests SET status = 'approved', approval_id = 'p2', approval_token = NULL, revision = revision + 1 WHERE id = ?", [c.id]);
    // Starting execution: the same keyed rule.
    await s.db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'6'.repeat(64)}`, c.id]);
    await s.db.run("UPDATE action_approvals SET consumed_at = ?, consumed_claim = 'k' WHERE id = 'p2'", [ts]);
    await expect(s.db.run("UPDATE action_requests SET status = 'executing', revision = revision + 1 WHERE id = ?", [c.id])).rejects.toThrow(/invalid_transition/);
    // A payload change in the database without a new hash is refused (migration 0023, as 0022).
    await expect(s.db.run("UPDATE action_requests SET type = 'preference.remove' WHERE id = ?", [a.id])).rejects.toThrow(/keyed_hash_required|invalid_transition/);
  });

  it('activation fills action and approval hashes so an existing approval stays valid; rollback clears both', async () => {
    const s = await setup();
    const a = await awaiting(s);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    const b = await awaiting(s, 'Synthetic: second.');
    expect(await s.db.all('SELECT payload_mac FROM action_approvals WHERE payload_mac IS NOT NULL')).toEqual([]);
    await s.encrypt();
    const mac = (await actionRow(s, a.id))!.payload_mac;
    expect(mac).toMatch(/^hmac:v1:/);
    expect(await s.db.first('SELECT payload_mac FROM action_approvals WHERE id = ?', [approved.approval!.id])).toEqual({ payload_mac: mac });
    // Key rotation re-keys both together.
    await s.rotate();
    await s.encrypt(); // re-run: re-keys every hash under ik2 (conditional on the drivers being unchanged)
    const rekeyed = (await actionRow(s, a.id))!.payload_mac;
    expect(rekeyed).toMatch(/^hmac:v1:ik2:/);
    expect(await s.db.first('SELECT payload_mac FROM action_approvals WHERE id = ?', [approved.approval!.id])).toEqual({ payload_mac: rekeyed });
    expect((await verifyBackfill(s.bctx(), s.keys(), { promote: false })).ok).toBe(true);
    // The approval made before activation executes under the keyed binding.
    expect((await actionOf(await s.api('POST', `/actions/${a.id}/execute`, { approvalId: approved.approval!.id }))).status).toBe('completed');
    // Rollback: every keyed hash cleared; the other action is still approvable and executable in plaintext mode.
    await rollbackBackfill(s.bctx());
    expect(await s.db.all('SELECT 1 FROM action_requests WHERE payload_mac IS NOT NULL UNION ALL SELECT 1 FROM action_approvals WHERE payload_mac IS NOT NULL')).toEqual([]);
    const ok = await actionOf(await s.api('POST', `/actions/${b.id}/approve`, { approvalToken: b.approvalToken }));
    expect((await actionOf(await s.api('POST', `/actions/${b.id}/execute`, { approvalId: ok.approval!.id }))).status).toBe('completed');
  });

  it('verification reports an approval whose hash is not its action’s', async () => {
    const s = await setup({ encrypted: true });
    const a = await awaiting(s);
    const approved = await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    await s.db.run('UPDATE action_approvals SET payload_mac = NULL WHERE id = ?', [approved.approval!.id]);
    const report = await verifyBackfill(s.bctx(), s.keys(), { promote: false });
    expect(report.ok).toBe(false);
    expect(report.hashes.find((h) => h.table === 'action_approvals')).toMatchObject({ missing: [approved.approval!.id] });
  });

  it('keyed checks are owner-bound', async () => {
    const s = await setup({ encrypted: true });
    await expect(actionPayloadMacMatches(s.keys(), 'someone-else', { type: 't', resource: 'r', payload: '{}' }, 'hmac:v1:ik1:x')).rejects.toThrow();
    await expect(exchangeRequestMacMatches(s.keys(), 'someone-else', 'x', 'hmac:v1:ik1:x')).rejects.toThrow();
  });
});

// ---- exchange requests --------------------------------------------------------------------------------------------

describe('F10.12 exchange request MAC', () => {
  const STALE = 5 * MIN;
  it('is written with the claim while encrypted, and every retry must match it as well as the unkeyed hash', async () => {
    const s = await setup({ encrypted: true });
    const input = requestInput(undefined, 'Synthetic question');
    const hash = await requestHash(undefined, 'Synthetic question');
    const first = await claimRequest(s.db, s.userId, 'req-00000001', hash, s.clock.now(), STALE, input);
    expect('claimed' in first).toBe(true);
    const row = (await s.db.first<{ request_mac: string | null; request_hash: string }>('SELECT request_mac, request_hash FROM exchange_requests'))!;
    expect(row.request_mac).toMatch(/^hmac:v1:ik1:[0-9a-f]{64}$/);
    expect(await exchangeRequestMacMatches(s.keys(), s.userId, input, row.request_mac!)).toBe(true);
    // Same request, in flight: request_in_progress (idempotency unchanged).
    await expect(claimRequest(s.db, s.userId, 'req-00000001', hash, s.clock.now(), STALE, input)).rejects.toMatchObject({ code: 'request_in_progress' });
    // A different message with the same id: refused.
    const other = requestInput(undefined, 'A different question');
    await expect(claimRequest(s.db, s.userId, 'req-00000001', await requestHash(undefined, 'A different question'), s.clock.now(), STALE, other)).rejects.toMatchObject({ code: 'request_id_reused' });
    // After the stale limit it is reclaimed by the same request (recovery unchanged).
    s.clock.advance(STALE + 1);
    expect('claimed' in (await claimRequest(s.db, s.userId, 'req-00000001', hash, s.clock.now(), STALE, input))).toBe(true);
  });

  it('a row whose keyed hash does not match is refused even when the unkeyed hash matches', async () => {
    const s = await setup({ encrypted: true });
    const hash = await requestHash(undefined, 'Synthetic question');
    const ts = s.clock.now().toISOString();
    await s.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, request_mac, status, claim, created_at, updated_at) VALUES ('x1', ?, 'req-forged01', ?, ?, 'failed', 'c', ?, ?)", [s.userId, hash, `hmac:v1:ik1:${'7'.repeat(64)}`, ts, ts]);
    await expect(claimRequest(s.db, s.userId, 'req-forged01', hash, s.clock.now(), STALE, requestInput(undefined, 'Synthetic question'))).rejects.toMatchObject({ code: 'request_id_reused' });
  });

  it('the database: required while encrypted, absent in plaintext, never filled or changed later, cleared by rollback', async () => {
    const s = await setup({ encrypted: true });
    const ts = s.clock.now().toISOString();
    await expect(s.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, status, claim, created_at, updated_at) VALUES ('x1', ?, 'req-nomac001', ?, 'pending', 'c', ?, ?)", [s.userId, 'a'.repeat(64), ts, ts])).rejects.toThrow(/keyed_hash_required/);
    await claimRequest(s.db, s.userId, 'req-00000002', await requestHash(undefined, 'q'), s.clock.now(), STALE, requestInput(undefined, 'q'));
    await expect(s.db.run('UPDATE exchange_requests SET request_mac = ?', [`hmac:v1:ik1:${'8'.repeat(64)}`])).rejects.toThrow(/keyed_hash_required/);
    await rollbackBackfill(s.bctx());
    expect(await s.db.all('SELECT request_mac FROM exchange_requests WHERE request_mac IS NOT NULL')).toEqual([]);
    // Plaintext mode: no keyed hash, and a retry after rollback still matches on the unkeyed hash.
    await expect(s.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, request_mac, status, claim, created_at, updated_at) VALUES ('x2', ?, 'req-withmac1', ?, ?, 'pending', 'c', ?, ?)", [s.userId, 'a'.repeat(64), `hmac:v1:ik1:${'8'.repeat(64)}`, ts, ts])).rejects.toThrow(/keyed_hash_required/);
    s.clock.advance(STALE + 1);
    expect('claimed' in (await claimRequest(s.db, s.userId, 'req-00000002', await requestHash(undefined, 'q'), s.clock.now(), STALE, requestInput(undefined, 'q')))).toBe(true);
  });

  it('the unkeyed request hash is never rewritten (Stage B adds only its 7-day clearing: f10-12-stage-b.test.ts)', async () => {
    const s = await setup();
    await claimRequest(s.db, s.userId, 'req-00000003', await requestHash(undefined, 'q'), s.clock.now(), STALE, requestInput(undefined, 'q'));
    await expect(s.db.run("UPDATE exchange_requests SET request_hash = ?", ['0'.repeat(64)])).rejects.toThrow(/owner_immutable|request_hash_retention/);
  });
});

// ---- conversation rename ------------------------------------------------------------------------------------------

describe('F10.12 conversation rename guard on the encrypted title', () => {
  async function conversation(s: S, title: string | null) {
    const id = crypto.randomUUID();
    const ct = await (await sealerFor(s.db, s.userId)).seal('conversations', 'title', { rowId: id }, title);
    await s.db.run('INSERT INTO conversations (id, user_id, title, title_ct) VALUES (?, ?, ?, ?)', [id, s.userId, title, ct]);
    return id;
  }
  for (const encrypted of [false, true]) {
    it(`renames only from the title the device showed; a stale rename is refused (${encrypted ? 'encrypted' : 'plaintext'})`, async () => {
      const s = await setup({ encrypted });
      const id = await conversation(s, 'Synthetic trip');
      expect(await renameConversation(s.db, s.userId, id, 'Synthetic holiday', 'Something else')).toBe('stale');
      expect(await renameConversation(s.db, s.userId, id, 'Synthetic holiday', 'Synthetic trip')).toBe('renamed');
      expect(await renameConversation(s.db, s.userId, id, 'Synthetic again', 'Synthetic trip')).toBe('stale');
      expect(await renameConversation(s.db, s.userId, 'missing', 'x', 'y')).toBe('not_found');
      // Concurrent renames from the same shown title: exactly one wins.
      const results = await Promise.all(['A', 'B', 'C'].map((t) => renameConversation(s.db, s.userId, id, `Synthetic ${t}`, 'Synthetic holiday')));
      expect(results.filter((r) => r === 'renamed')).toHaveLength(1);
      // Untitled.
      const untitled = await conversation(s, null);
      expect(await renameConversation(s.db, s.userId, untitled, 'Named', null)).toBe('renamed');
      expect(await renameConversation(s.db, s.userId, untitled, 'Again', null)).toBe('stale');
    });
  }

  it('encrypted: the guard reads the decrypted title, not the plaintext column', async () => {
    const s = await setup({ encrypted: true });
    const id = await conversation(s, 'Synthetic trip');
    // Damage the plaintext column only (its dual-write rule removed for the test): the guard is unaffected.
    await s.db.run('DROP TRIGGER conversations_dual_write_update');
    await s.db.run("UPDATE conversations SET title = 'garbage' WHERE id = ?", [id]);
    expect(await renameConversation(s.db, s.userId, id, 'x', 'garbage')).toBe('stale');
    expect(await renameConversation(s.db, s.userId, id, 'Synthetic holiday', 'Synthetic trip')).toBe('renamed');
  });
});

// ---- integrations ---------------------------------------------------------------------------------------------------

describe('F10.12 integration identity: import, change, unchanged and deletion by keyed identity', () => {
  async function calendar(encrypted: boolean) {
    const s = await setup({ encrypted });
    const reauth = async () => expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    const importNow = async () => importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body);
    const records = async (query = '?history=1') => importedRecordsResponseSchema.parse((await s.json('GET', `/integrations/records${query}`)).body).records;
    return { ...s, reauth, importNow, records };
  }

  for (const encrypted of [false, true]) {
    it(`imports, detects unchanged and changed items, deletes every version and never re-imports it (${encrypted ? 'encrypted' : 'plaintext'})`, async () => {
      const s = await calendar(encrypted);
      expect(await s.importNow()).toMatchObject({ imported: 5, updated: 0, unchanged: 0 });
      expect(await s.importNow()).toMatchObject({ imported: 0, updated: 0, unchanged: 5 });
      s.clock.advance(8 * DAY);
      await s.signIn();
      expect(await s.importNow()).toMatchObject({ imported: 0, updated: 1, unchanged: 4 });
      const versions = (await s.records()).filter((r) => r.provenance.externalId === 'cal-1003');
      expect(versions.map((r) => r.status)).toEqual(['superseded', 'available']);
      for (const r of await s.records()) expect(r.provenance.contentSha256).toBeNull();
      await s.reauth();
      expect((await s.api('DELETE', `/integrations/records/${versions[1]!.id}`)).status).toBe(204);
      const after = (await s.records()).filter((r) => r.provenance.externalId === 'cal-1003');
      expect(after.map((r) => r.status)).toEqual(['deleted', 'deleted']);
      expect(await s.db.all("SELECT title, body, content_hash, content_mac, title_ct FROM integration_records WHERE status = 'deleted'")).toEqual([
        { title: '', body: '', content_hash: null, content_mac: null, title_ct: null },
        { title: '', body: '', content_hash: null, content_mac: null, title_ct: null },
      ]);
      expect(await s.importNow()).toMatchObject({ imported: 0, skippedDeleted: 1 });
      expect((await verifyAuditChain(s.db, s.auditKeys)).status).toBe('verified');
    });
  }

  it('encrypted: erasure finds every version by keyed identity (also across a key rotation), not by the plaintext id', async () => {
    const s = await calendar(true);
    await s.importNow();
    s.clock.advance(8 * DAY);
    await s.signIn();
    await s.rotate(); // the new version is hashed under ik2, the old one stays under ik1
    expect(await s.importNow()).toMatchObject({ updated: 1 });
    const versions = await s.db.all<{ id: string; external_id_mac: string; status: string }>("SELECT id, external_id_mac, status FROM integration_records WHERE provider = 'mock_calendar' AND (status = 'superseded' OR id IN (SELECT id FROM integration_records WHERE supersedes IS NOT NULL)) ORDER BY rowid");
    expect(versions.map((v) => v.external_id_mac.split(':')[2])).toEqual(['ik1', 'ik2']);
    // Damage the plaintext external id of the old version (its rules removed for the test): erasure still finds it.
    await s.db.run('DROP TRIGGER integration_records_change');
    await s.db.run('DROP TRIGGER integration_records_dual_write_update');
    await s.db.run('DROP TRIGGER integration_records_keyed_hash_update');
    await s.db.run("UPDATE integration_records SET external_id = 'damaged' WHERE id = ?", [versions[0]!.id]);
    await s.reauth();
    expect((await s.api('DELETE', `/integrations/records/${versions[1]!.id}`)).status).toBe(204);
    expect(await s.db.all('SELECT status FROM integration_records WHERE id IN (?, ?)', [versions[0]!.id, versions[1]!.id])).toEqual([{ status: 'deleted' }, { status: 'deleted' }]);
  });

  it('the keyed unique indexes refuse a second current version of one keyed identity', async () => {
    const s = await calendar(true);
    await s.importNow();
    const r = (await s.db.first<{ id: string; external_id_mac: string }>("SELECT id, external_id_mac FROM integration_records WHERE status = 'available' LIMIT 1"))!;
    const other = (await s.db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' AND id <> ? LIMIT 1", [r.id]))!;
    await expect(s.db.run('UPDATE integration_records SET external_id_mac = ? WHERE id = ?', [r.external_id_mac, other.id])).rejects.toThrow(/UNIQUE/);
  });
});

// ---- deletion-journal evidence ------------------------------------------------------------------------------------

describe('F10.12 deletion-journal evidence: keyed grouping, identical to the legacy grouping', () => {
  it('collects the same evidence by keyed identity as by the plaintext identity, also across key versions', async () => {
    const s = await setup({ encrypted: true });
    expect((await s.api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    await s.json('POST', '/integrations/mock_calendar/connect');
    await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' });
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    s.clock.advance(8 * DAY);
    await s.signIn();
    await s.rotate();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    const ids = await s.db.all<{ id: string; external_id: string }>("SELECT id, external_id FROM integration_records WHERE status = 'available' ORDER BY external_id");
    for (const id of [ids.find((r) => r.external_id === 'cal-1003')!.id, ids.find((r) => r.external_id === 'cal-1001')!.id]) expect((await s.api('DELETE', `/integrations/records/${id}`)).status).toBe(204);
    const keyed = await collectEvidence({ db: s.db, ownerId: s.userId, now: s.clock.now() });
    expect(keyed.candidates.filter((c) => c.kind === 'integration_record')).toHaveLength(3);
    expect(keyed.reportOnly.filter((r) => r.kind === 'integration_record')).toEqual([]);
    // The legacy grouping (no keyed identities: state as before encryption) gives exactly the same evidence.
    await s.db.run('UPDATE integration_records SET external_id_mac = NULL');
    const legacy = await collectEvidence({ db: s.db, ownerId: s.userId, now: s.clock.now() });
    expect(keyed).toEqual(legacy);
  });

  it('groups the versions of one item by keyed identity, without reading the plaintext id', async () => {
    const s = await setup({ encrypted: true });
    expect((await s.api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    await s.json('POST', '/integrations/mock_calendar/connect');
    await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' });
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    s.clock.advance(8 * DAY);
    await s.signIn();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' }); // cal-1003: two versions, both under ik1
    const [old, current] = await s.db.all<{ id: string }>("SELECT id FROM integration_records WHERE external_id = 'cal-1003' ORDER BY rowid");
    // Damage the plaintext id of the old version (rules removed for the test).
    for (const t of ['integration_records_change', 'integration_records_dual_write_update', 'integration_records_keyed_hash_update']) await s.db.run(`DROP TRIGGER ${t}`);
    await s.db.run("UPDATE integration_records SET external_id = 'damaged' WHERE id = ?", [old!.id]);
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('DELETE', `/integrations/records/${current!.id}`)).status).toBe(204);
    const evidence = await collectEvidence({ db: s.db, ownerId: s.userId, now: s.clock.now() });
    const mine = evidence.candidates.filter((c) => c.kind === 'integration_record');
    expect(mine.map((c) => c.record_id).sort()).toEqual([old!.id, current!.id].sort());
    expect(evidence.reportOnly.filter((r) => r.kind === 'integration_record')).toEqual([]);
  });
});

// ---- audit chain --------------------------------------------------------------------------------------------------

describe('F10.12 historical audit entries are never rewritten', () => {
  it('legacy unkeyed payload hashes stay in earlier entries; the chain verifies across the migration and activation', async () => {
    const s = await setup();
    const a = await awaiting(s);
    const legacy = await s.db.all('SELECT * FROM audit_logs ORDER BY chain_seq');
    expect(legacy.some((r) => String((r as { metadata: string }).metadata).includes(a.payloadHash!))).toBe(true);
    await s.encrypt();
    await actionOf(await s.api('POST', `/actions/${a.id}/approve`, { approvalToken: a.approvalToken }));
    const now = await s.db.all('SELECT * FROM audit_logs ORDER BY chain_seq');
    expect(now.slice(0, legacy.length)).toEqual(legacy);
    expect((await verifyAuditChain(s.db, s.auditKeys)).status).toBe('verified');
    // The migration file never touches audit_logs.
    expect(readFileSync(join(MIGRATIONS_DIR, M23), 'utf8').replace(/--.*$/gm, '')).not.toMatch(/audit_logs/);
  });
});
