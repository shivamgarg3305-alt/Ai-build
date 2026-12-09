// F10.12 Stage C preparation part 3: re-keying keyed hashes in 'verified' (before and after a synthetic purge) and the
// read-only commitment preflight. SYNTHETIC DATA ONLY, in throwaway temporary databases. Every commitment here is the
// synthetic test fixture and every purge a raw UPDATE in a throwaway database; nothing here (or in src/) commits or
// purges a real database.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addPreference } from '../src/assistant/store';
import { withAuditChain } from '../src/auth/audit';
import { plaintextDigest, runEncryptionCommand } from '../src/crypto/activation';
import { createBackup, setupBackupKeys, type BackupEnv } from '../src/crypto/backup';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import {
  BackfillStopped,
  encryptForField,
  FIELD_REGISTRY,
  hashesNotOnCurrentVersion,
  keyedHashFor,
  keyedHashSpecOf,
  pendingRekey,
  REKEY_EVENTS,
  rekeyKeyedHashes,
  runBackfill,
  startBackfill,
  verifyBackfill,
} from '../src/crypto/encrypted-storage';
import { addKeyVersion, initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { encodeRecoveryKey, generateRecoveryKey, loadServerWrappingKeys, decodeRecoveryKey } from '../src/crypto/key-wrapping';
import { commitmentPreflight, PREFLIGHT_CHECKS, runPreflightCommand } from '../src/crypto/preflight';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import type { DeletionJournal } from '../src/journal/deletion-journal';
import { openNodeJournal } from '../src/journal/node-journal';
import { addVersion, createEntity, createLink } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory } from '../src/memory/vault';
import { CSRF_HEADERS, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit, writeJournalMarker } from './commitment-fixture';

// Several file-backed worlds per test: near vitest's 5s default alone, over it under a parallel full run.
vi.setConfig({ testTimeout: 120_000 });
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const START = Date.parse('2026-12-09T09:00:00.000Z');
const MIN = 60_000;
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const b64 = () => toBase64Url(randomKeyBytes());
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('these tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

/** A file-backed synthetic EVIE, encrypted and verified, with varied data, a journal, backup keys and a known RK. */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'evie-c3-'));
  temps.push(dir);
  const dbPath = join(dir, 'data', 'primary.db');
  const jpath = join(dir, 'journal', 'deletion-journal.db');
  const storage = join(dir, 'storage');
  mkdirSync(storage, { recursive: true });
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const wrap = `w1:${b64()}`;
  const rk = generateRecoveryKey();
  let journal: DeletionJournal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }, clock.now()))!;
  let app = createTestApp({ dbPath, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
  let token = await registerOwner(app.app);
  const ownerId = (await app.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const auditKeys = app.services.config.auditKeys;
  const wrapKeys = await loadServerWrappingKeys(app.services.config.contentWrapKeys);
  await initialiseKeyHierarchy({ db: app.db, auditKeys, userId: ownerId, now: clock.now(), wrapKeys }, rk);
  const config = {
    ...app.services.config,
    databasePath: dbPath,
    storageDir: storage,
    deletionJournal: { keys: [J1], path: jpath },
    backup: { keys: [{ id: 'b1', secret: b64() }], dir: join(dir, 'backups', 'db'), journalDir: join(dir, 'backups', 'journal') },
  };
  const env = (over: { platform?: NodeJS.Platform; config?: Partial<typeof config> } = {}): BackupEnv => ({ config: { ...config, ...over.config }, now: clock.now, platform: over.platform ?? 'linux' });
  await setupBackupKeys(env(), rk);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json().catch(() => null)) as Record<string, any>) };
  };
  const keys = () => loadKeyHierarchy({ db: app.db, userId: ownerId, wrapKeys });
  const kctx = () => ({ db: app.db, auditKeys, userId: ownerId, now: clock.now(), wrapKeys });
  const bctx = () => ({ db: app.db, auditKeys, userId: ownerId, now: clock.now() });
  const vctx = () => ({ db: app.db, auditKeys, userId: ownerId, now: clock.now() });
  const m1 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory', subject: 'owner', attribute: 'colour', evidence, status: 'active', change: 'created' })).memory;
  await correctMemory(vctx(), m1.id, { content: 'Synthetic memory corrected', reason: 'synthetic reason', evidence });
  const m2 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory two', evidence, status: 'active', change: 'created' })).memory;
  const m3 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory erased', evidence, status: 'active', change: 'created' })).memory;
  const e1 = (await createEntity(vctx(), { type: 'person', title: 'Synthetic person', note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(vctx(), { type: 'place', title: 'Synthetic place', evidence })).entity;
  await addVersion(vctx(), e1.id, { change: 'corrected', title: 'Synthetic person corrected', evidence });
  await createLink(vctx(), { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  await addPreference(app.db, ownerId, 'Synthetic preference', clock.now());
  await deleteMemory(vctx(), m3.id);
  expect((await json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  for (const capability of ['prepare', 'execute']) expect((await json('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
  const a1 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic approved' } })).body!['action'];
  const s1 = (await json('POST', `/actions/${a1.id}/submit`)).body!['action'];
  expect((await json('POST', `/actions/${a1.id}/approve`, { approvalToken: s1.approvalToken })).status).toBe(200);
  const a2 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic waiting' } })).body!['action'];
  const s2 = (await json('POST', `/actions/${a2.id}/submit`)).body!['action'];
  const k = await keys();
  await startBackfill(bctx(), k);
  await runBackfill(bctx(), k);
  expect((await verifyBackfill(bctx(), k)).ok).toBe(true);

  const stop = async () => {
    await app.db.close().catch(() => undefined);
    await (journal.db as SqliteDatabase).close().catch(() => undefined);
  };
  const start = async () => {
    journal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }))!;
    app = createTestApp({ dbPath, migrate: false, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
    return app;
  };
  const login = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    if (res.status === 200) token = sessionTokenOf(res)!;
    return res.status;
  };
  /** Index and lookup key rotation (new versions, older ones kept), as the owner would run it with the RK. */
  const rotate = async () => {
    await addKeyVersion(kctx(), 'ik', rk);
    await addKeyVersion(kctx(), 'lk', rk);
  };
  return { dir, dbPath, jpath, clock, rk, wrapKeys, ownerId, auditKeys, config, env, json, keys, bctx, vctx, rotate, m1, m2, e1, a1, waiting: s2, stop, start, login, get app() { return app; }, get db() { return app.db; }, get journal() { return journal; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** TEST DATABASES ONLY: synthetic commitment, then every plaintext value with its copy purged (raw SQL). */
async function commitAndPurge(w: World) {
  await syntheticCommit(w.db, w.auditKeys, w.clock.now());
  for (const f of FIELD_REGISTRY) await w.db.run(`UPDATE ${f.table} SET ${f.column} = NULL WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL`);
  await w.db.run('UPDATE memories SET search_text = NULL WHERE content IS NULL');
  await w.db.run('UPDATE life_entities SET search_text = NULL WHERE title IS NULL');
  await w.db.run("UPDATE integration_records SET content_hash = NULL WHERE title IS NULL AND status <> 'deleted'");
  await w.db.run('UPDATE action_requests SET payload_hash = NULL WHERE payload IS NULL');
  await w.db.run('UPDATE action_approvals SET payload_hash = NULL WHERE payload_mac IS NOT NULL');
}
/** Simulated damage at the file level (a throwaway database): the table's rules removed, the change made, restored. */
async function tamper(db: Database, table: string, sql: string, params: unknown[] = [], options: { foreignKeysOff?: boolean } = {}) {
  const triggers = await db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", [table]);
  for (const tr of triggers) await db.run(`DROP TRIGGER ${tr.name}`);
  await db.run('PRAGMA ignore_check_constraints = ON');
  if (options.foreignKeysOff) await db.run('PRAGMA foreign_keys = OFF');
  try {
    await db.run(sql, params as never);
  } finally {
    if (options.foreignKeysOff) await db.run('PRAGMA foreign_keys = ON');
    await db.run('PRAGMA ignore_check_constraints = OFF');
    for (const tr of triggers) await db.run(tr.sql);
  }
}
const stopped = async (e: unknown) => {
  expect(e).toBeInstanceOf(BackfillStopped);
  return (e as BackfillStopped).code;
};
const allHashes = async (db: Database) => ({
  users: await db.all('SELECT id, email_lookup FROM users ORDER BY rowid'),
  memories: await db.all('SELECT id, content_mac, subject_mac, attribute_mac FROM memories ORDER BY rowid'),
  records: await db.all('SELECT id, external_id_mac, content_mac FROM integration_records ORDER BY rowid'),
  actions: await db.all('SELECT id, payload_mac FROM action_requests ORDER BY rowid'),
  approvals: await db.all('SELECT id, payload_mac FROM action_approvals ORDER BY rowid'),
});
const auditMetadata = async (db: Database) => (await db.all<{ event: string; metadata: string }>('SELECT event, metadata FROM audit_logs WHERE event LIKE ? ORDER BY chain_seq', ['encryption.rekey_%']));

// ---- Part A: re-keying --------------------------------------------------------------------------------------------

describe('F10.12 Stage C prep part 3: re-keying keyed hashes in verified state', () => {
  it('before commitment: every hash moves to the new versions; state, plaintext, copies, old keys and lookups unchanged', async () => {
    const w = await world();
    const digest = await plaintextDigest(w.db as SqliteDatabase);
    const copies = await w.db.all('SELECT id, content_ct, subject_ct FROM memories ORDER BY rowid');
    await w.rotate();
    const keys = await w.keys();
    expect(keys.indexKeys.current).toBe('ik2');
    const older = await hashesNotOnCurrentVersion(w.db, keys);
    expect(Object.keys(older).sort()).toEqual(['action_requests.payload_mac', 'integration_records.content_mac', 'integration_records.external_id_mac', 'memories.attribute_mac', 'memories.content_mac', 'memories.subject_mac', 'users.email_lookup'].sort());
    expect((await verifyBackfill(w.bctx(), keys)).hashes.reduce((n, h) => n + h.olderKeyVersion, 0)).toBeGreaterThan(10);
    const r = await rekeyKeyedHashes(w.bctx(), keys);
    expect(r).toMatchObject({ resumed: false, finished: true, concurrent: 0 });
    expect(r.approvals).toBe(1);
    expect(await hashesNotOnCurrentVersion(w.db, keys)).toEqual({});
    const v = await verifyBackfill(w.bctx(), keys);
    expect(v.ok).toBe(true);
    expect(v.hashes.every((h) => h.olderKeyVersion === 0)).toBe(true);
    expect(await w.db.first('SELECT state FROM encryption_state')).toEqual({ state: 'verified' });
    expect((await plaintextDigest(w.db as SqliteDatabase)).digest).toBe(digest.digest);
    expect(await w.db.all('SELECT id, content_ct, subject_ct FROM memories ORDER BY rowid')).toEqual(copies);
    // Older key versions are kept (retirement is a separate, authorised step).
    expect((await w.db.all<{ version: string }>("SELECT version FROM content_key_versions WHERE purpose IN ('ik', 'lk') ORDER BY version")).map((x) => x.version)).toEqual(['ik1', 'ik2', 'lk1', 'lk2']);
    // The approval follows its action exactly.
    const pair = await w.db.first<{ a: string; p: string }>('SELECT a.payload_mac AS a, p.payload_mac AS p FROM action_approvals p JOIN action_requests a ON a.id = p.action_id');
    expect(pair!.a).toBe(pair!.p);
    expect(pair!.a).toMatch(/^hmac:v1:ik2:/);
    // Lookups behave as before: sign-in (lookup key), duplicate memory detection and import identity (index key).
    expect(await w.login()).toBe(200);
    expect((await w.json('POST', '/memories', { category: 'fact', content: 'Synthetic memory two', evidence: { kind: 'owner_stated', confidence: 'high' } })).status).toBe(409);
    expect((await w.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ imported: 0, unchanged: 5 });
    // Audited with counts and versions only.
    const audit = await auditMetadata(w.db);
    expect(audit[0]!.event).toBe(REKEY_EVENTS.started);
    expect(audit.at(-1)!.event).toBe(REKEY_EVENTS.completed);
    expect(audit.slice(1, -1).every((a) => a.event === REKEY_EVENTS.progress)).toBe(true);
    expect(audit.map((a) => a.metadata).join('\n')).not.toMatch(/Synthetic|owner@example|hmac:v1:[a-z0-9]+:[0-9a-f]{8}/);
    expect(await pendingRekey(w.db)).toBeNull();
    // A second run has nothing to do.
    expect(await rekeyKeyedHashes(w.bctx(), keys)).toMatchObject({ finished: true, rekeyed: {}, approvals: 0 });
  });

  it('after a synthetic purge: inputs come from the decrypted copies; purged values stay purged; lookups and approval work', async () => {
    const w = await world();
    await commitAndPurge(w);
    await w.rotate();
    const keys = await w.keys();
    const purgedBefore = await w.db.all('SELECT id, content, subject, content_ct FROM memories ORDER BY rowid');
    const r = await rekeyKeyedHashes(w.bctx(), keys);
    expect(r).toMatchObject({ finished: true, concurrent: 0 });
    expect(await hashesNotOnCurrentVersion(w.db, keys)).toEqual({});
    expect(await w.db.all('SELECT id, content, subject, content_ct FROM memories ORDER BY rowid')).toEqual(purgedBefore);
    const v = await verifyBackfill(w.bctx(), keys);
    expect(v.ok).toBe(true);
    expect(v.committed).toBe(true);
    expect(await w.login()).toBe(200);
    // The waiting action (purged payload) is approved through its re-keyed hash.
    const ok = await w.json('POST', `/actions/${w.waiting.id}/approve`, { approvalToken: w.waiting.approvalToken });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await w.db.first<{ payload_mac: string }>('SELECT payload_mac FROM action_approvals WHERE action_id = ?', [w.waiting.id]))!.payload_mac).toMatch(/^hmac:v1:ik2:/);
  });

  it('an interrupted run resumes under its run id; every hash is re-keyed exactly once', async () => {
    const w = await world();
    await w.rotate();
    const keys = await w.keys();
    const toDo = Object.values(await hashesNotOnCurrentVersion(w.db, keys)).reduce((a, b) => a + b, 0);
    const r1 = await rekeyKeyedHashes(w.bctx(), keys, { batchSize: 2, maxBatches: 2 });
    expect(r1.finished).toBe(false);
    expect((await pendingRekey(w.db))!.runId).toBe(r1.runId);
    // A crash in the middle of the next run (after a batch landed).
    let n = 0;
    await expect(rekeyKeyedHashes(w.bctx(), keys, { batchSize: 2, hook: () => { if (++n === 3) throw new Error('synthetic crash'); } })).rejects.toThrow('synthetic crash');
    expect((await pendingRekey(w.db))!.runId).toBe(r1.runId);
    const before = await hashesNotOnCurrentVersion(w.db, keys);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    const r3 = await rekeyKeyedHashes(w.bctx(), keys, { batchSize: 2 });
    expect(r3).toMatchObject({ runId: r1.runId, resumed: true, finished: true });
    expect(await pendingRekey(w.db)).toBeNull();
    expect(await hashesNotOnCurrentVersion(w.db, keys)).toEqual({});
    expect((await verifyBackfill(w.bctx(), keys)).ok).toBe(true);
    // Exactly once: the re-keyed counts of all runs add up to the number of hashes.
    const total = (await auditMetadata(w.db)).filter((a) => a.event === REKEY_EVENTS.progress).reduce((s, a) => s + Number(JSON.parse(a.metadata).written), 0);
    expect(total).toBe(toDo);
  });

  it('a concurrent write wins: a row changed between read and write is left to the application, then re-keyed by the next run', async () => {
    const w = await world();
    await w.rotate();
    const keys = await w.keys();
    const db = w.db;
    const racing = Object.create(db) as Database;
    let raced = false;
    racing.batch = async (stmts) => {
      if (!raced && stmts.some((s) => /UPDATE memories SET subject_mac/.test(s.sql))) {
        raced = true;
        // The application corrects the subject meanwhile (new value, new copy, new hash under the CURRENT version).
        const spec = keyedHashSpecOf('memories', 'subject_mac');
        await tamper(db, 'memories', 'UPDATE memories SET subject = ?, subject_mac = ? WHERE id = ?', ['someone', await keyedHashFor(keys, spec, w.ownerId, 'someone'), w.m1.id]);
      }
      return db.batch(stmts);
    };
    const r = await rekeyKeyedHashes({ ...w.bctx(), db: racing }, keys);
    expect(raced).toBe(true);
    expect(r.concurrent).toBe(1);
    // The application's value stands (never overwritten with a hash of the old subject).
    expect((await db.first<{ subject_mac: string }>('SELECT subject_mac FROM memories WHERE id = ?', [w.m1.id]))!.subject_mac).toBe(await keyedHashFor(keys, keyedHashSpecOf('memories', 'subject_mac'), w.ownerId, 'someone'));
    expect(await hashesNotOnCurrentVersion(db, keys)).toEqual({});
  });

  it('uniqueness holds: a re-key that would duplicate a unique lookup stops, writes nothing of that batch, and the unique rule still refuses duplicates', async () => {
    const w = await world();
    const recs = await w.db.all<{ id: string; provider: string; scope: string; external_id: string }>("SELECT id, provider, scope, external_id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 2");
    // (Purged, so only the keyed hash identifies the item: the plaintext unique index no longer sees it.)
    await commitAndPurge(w);
    await w.rotate();
    const keys = await w.keys();
    // Record B is made to name record A's item (its copy and hash, under the NEW version; A still has the old one).
    const spec = keyedHashSpecOf('integration_records', 'external_id_mac');
    const newA = await keyedHashFor(keys, spec, w.ownerId, JSON.stringify([recs[0]!.provider, recs[0]!.scope, recs[0]!.external_id]));
    const copyB = await encryptForField(keys, FIELD_REGISTRY.find((f) => f.table === 'integration_records' && f.column === 'external_id')!, { rowId: recs[1]!.id, ownerId: w.ownerId, recordVersion: null }, recs[0]!.external_id);
    await tamper(w.db, 'integration_records', 'UPDATE integration_records SET external_id_ct = ?, external_id_mac = ? WHERE id = ?', [copyB, newA, recs[1]!.id]);
    const before = await w.db.all('SELECT id, external_id_mac FROM integration_records ORDER BY rowid');
    const e = await rekeyKeyedHashes(w.bctx(), keys).then(() => null, (x: unknown) => x);
    expect(await stopped(e)).toBe('unique_conflict');
    expect(await w.db.all('SELECT id, external_id_mac FROM integration_records ORDER BY rowid')).toEqual(before);
    // The sign-in lookup stays unique after a clean re-key.
    const w2 = await world();
    await w2.rotate();
    await rekeyKeyedHashes(w2.bctx(), await w2.keys());
    const lookup = (await w2.db.first<{ email_lookup: string }>('SELECT email_lookup FROM users'))!.email_lookup;
    expect(lookup).toMatch(/^hmac:v1:lk2:/);
    await expect(tamper(w2.db, 'users', "INSERT INTO users (id, email, display_name, password_hash, email_lookup) VALUES ('u2', NULL, NULL, 'x', ?)", [lookup])).rejects.toThrow(/UNIQUE/);
  });

  it('refuses, without writing anything: tampered copy, lost copy, a hash under a key version not held, a wrong hash, and a state other than verified', async () => {
    const cases: [string, (w: World) => Promise<void>, string][] = [
      ['tampered copy', async (w) => tamper(w.db, 'memories', "UPDATE memories SET subject_ct = 'enc:v1:AAAA' WHERE id = ?", [w.m1.id]), 'existing_ciphertext_mismatch'],
      ['lost copy', async (w) => tamper(w.db, 'memories', 'UPDATE memories SET subject_ct = NULL WHERE id = ?', [w.m1.id]), 'existing_hash_mismatch'],
      ['unknown key version', async (w) => tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = ? WHERE id = ?', [`hmac:v1:ik9:${'0'.repeat(64)}`, w.m1.id]), 'unknown_key_version'],
      ['wrong hash', async (w) => tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'0'.repeat(64)}`, w.m1.id]), 'existing_hash_mismatch'],
    ];
    for (const [name, damage, code] of cases) {
      const w = await world();
      await commitAndPurge(w);
      await w.rotate();
      await damage(w);
      const before = await allHashes(w.db);
      const e = await rekeyKeyedHashes(w.bctx(), await w.keys(), { batchSize: 1000 }).then(() => null, (x: unknown) => x);
      expect(await stopped(e), name).toBe(code);
      expect((e as BackfillStopped).rowIds, name).toEqual([w.m1.id]);
      // (Columns re-keyed before the stop are complete; the stopped column is untouched.)
      const subj = (x: Awaited<ReturnType<typeof allHashes>>) => (x.memories as { subject_mac: string | null }[]).map((m) => m.subject_mac);
      expect(subj(await allHashes(w.db)), name).toEqual(subj(before));
    }
    const w = await world();
    await startBackfill(w.bctx(), await w.keys());
    const e = await rekeyKeyedHashes(w.bctx(), await w.keys()).then(() => null, (x: unknown) => x);
    expect(await stopped(e)).toBe('not_verified');
    expect(await w.db.first('SELECT state FROM encryption_state')).toEqual({ state: 'backfilling' });
  });

  it('the maintenance command: verified only, password and typed confirmation, counts only in its output', async () => {
    const w = await world();
    await w.rotate();
    await w.stop();
    const primary = SqliteDatabase.open(w.dbPath);
    const { attachContentKeys } = await import('../src/crypto/dual-write');
    attachContentKeys(primary, w.config.contentWrapKeys);
    const out: string[] = [];
    const answers = [PASSWORD, 'RE-KEY KEYED HASHES'];
    const outcome = await runEncryptionCommand('rekey', {
      env: { primary, config: w.config, now: w.clock.now, platform: 'linux' },
      interactive: true,
      io: { write: (t) => void out.push(t), prompt: async () => answers.shift()! },
      checkOwnerPassword: async (pw) => pw === PASSWORD,
      lock: () => ({ release: () => undefined, update: () => undefined }) as never,
    });
    expect(outcome, out.join('')).toBe('completed');
    expect(out.join('')).toMatch(/every keyed hash is on the current key version/);
    expect(out.join('')).not.toMatch(/Synthetic|owner@example|hmac:/);
    expect(await primary.first('SELECT state FROM encryption_state')).toEqual({ state: 'verified' });
    await primary.close();
  });
});

// ---- Part B: the commitment preflight -----------------------------------------------------------------------------

/** A world ready for commitment: current key versions everywhere, and a fresh backup of exactly the current state. */
async function readyWorld() {
  const w = await world();
  await w.stop();
  await createBackup(w.env());
  return w;
}
const fileState = (w: World) => [w.dbPath, `${w.dbPath}-wal`, w.jpath, `${w.jpath}-wal`].map((p) => (existsSync(p) ? readFileSync(p).toString('base64') : null));
const statusOf = (r: Awaited<ReturnType<typeof commitmentPreflight>>, id: string) => r.checks.find((c) => c.id === id)!;

describe('F10.12 Stage C prep part 3: the read-only commitment preflight', () => {
  it('ready when every precondition holds, and read only: the database, the journal and the audit chain are byte-identical afterwards', async () => {
    const w = await readyWorld();
    const before = fileState(w);
    const r = await commitmentPreflight(w.env(), { recoveryKey: w.rk });
    expect(r.checks.map((c) => c.id)).toEqual([...PREFLIGHT_CHECKS]);
    expect(r.checks.filter((c) => c.status !== 'passed')).toEqual([]);
    expect(r.ready).toBe(true);
    expect(fileState(w)).toEqual(before);
    // Nothing was committed: the commitment table is empty and the journal has no marker.
    const db = SqliteDatabase.openReadOnly(w.dbPath);
    expect(await db.first('SELECT COUNT(*) AS n FROM encryption_commitment')).toEqual({ n: 0 });
    await db.close();
    expect(JSON.stringify(r)).not.toMatch(/Synthetic|owner@example/);
  });

  it('recovery key: missing -> unavailable, wrong -> failed; either way NOT ready', async () => {
    const w = await readyWorld();
    const none = await commitmentPreflight(w.env());
    expect(statusOf(none, 'recovery_key')).toMatchObject({ status: 'unavailable', code: 'recovery_key_not_provided' });
    expect(none.ready).toBe(false);
    const wrong = await commitmentPreflight(w.env(), { recoveryKey: generateRecoveryKey() });
    expect(statusOf(wrong, 'recovery_key').status).toBe('failed');
    expect(wrong.ready).toBe(false);
  });

  it('backup: missing, not current (a change since), too old, or its journal set missing -> failed', async () => {
    const w = await world();
    await w.stop();
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'backup')).toMatchObject({ status: 'failed', code: 'no_backup' });
    const b = await createBackup(w.env());
    await w.start();
    await addPreference(w.db, w.ownerId, 'Synthetic later', w.clock.now());
    await withAuditChain(w.db, w.auditKeys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event: 'synthetic.later', entityType: 'test' }, w.clock.now())).statement], result: undefined }));
    await w.stop();
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'backup')).toMatchObject({ status: 'failed', code: 'backup_not_current' });
    const b2 = await createBackup(w.env());
    w.clock.advance(25 * 60 * MIN);
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'backup')).toMatchObject({ status: 'failed', code: 'backup_stale' });
    { const r = await commitmentPreflight(w.env(), { recoveryKey: w.rk, maxBackupAgeMs: 26 * 60 * MIN }); expect(statusOf(r, 'backup'), JSON.stringify(statusOf(r, 'backup'))).toMatchObject({ status: 'passed' }); }
    rmSync(join(w.config.backup.journalDir, b2.journal.id), { recursive: true });
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk, maxBackupAgeMs: 26 * 60 * MIN }), 'backup')).toMatchObject({ status: 'failed', code: 'journal_backup_missing' });
    expect(b.primary.id).not.toBe(b2.primary.id);
  });

  it('keyed hashes on an older version, a pending re-key and a pending checkpoint each make it NOT ready', async () => {
    const w = await world();
    await w.rotate();
    const keys = await w.keys();
    await rekeyKeyedHashes(w.bctx(), keys, { batchSize: 1, maxBatches: 1 });
    await w.stop();
    await createBackup(w.env());
    const r = await commitmentPreflight(w.env(), { recoveryKey: w.rk });
    expect(statusOf(r, 'keyed_hash_versions')).toMatchObject({ status: 'failed', code: 'older_key_version_present' });
    expect(statusOf(r, 'no_pending_operations')).toMatchObject({ status: 'failed', code: 'rekey_pending' });
    await w.start();
    await rekeyKeyedHashes(w.bctx(), keys);
    await tamper(w.db, 'encryption_backfill_progress', "UPDATE encryption_backfill_progress SET status = 'pending' WHERE rowid = (SELECT MIN(rowid) FROM encryption_backfill_progress)");
    await w.stop();
    await createBackup(w.env());
    const r2 = await commitmentPreflight(w.env(), { recoveryKey: w.rk });
    expect(statusOf(r2, 'keyed_hash_versions').status).toBe('passed');
    expect(statusOf(r2, 'no_pending_operations')).toMatchObject({ status: 'failed', code: 'backfill_checkpoint_pending' });
    expect(statusOf(r2, 'encrypted_records').status).toBe('failed'); // (verification requires every checkpoint done)
    expect(r2.ready).toBe(false);
  });

  it('an invalid audit chain, inconsistent commitment evidence, an incomplete copy, or a commitment already made -> failed', async () => {
    // Audit chain altered.
    const w1 = await readyWorld();
    await w1.start();
    await tamper(w1.db, 'audit_logs', "UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 3");
    await w1.stop();
    const r1 = await commitmentPreflight(w1.env(), { recoveryKey: w1.rk });
    expect(statusOf(r1, 'audit_chain').status).toBe('failed');
    expect(statusOf(r1, 'deletion_journal')).toMatchObject({ status: 'failed', code: 'deletion_journal_audit_unverified' });
    // An interrupted marker (journal written, database not).
    const w2 = await world();
    await writeJournalMarker(w2.db, w2.journal, w2.clock.now());
    await w2.stop();
    const r2 = await commitmentPreflight(w2.env(), { recoveryKey: w2.rk });
    expect(statusOf(r2, 'commitment_evidence')).toMatchObject({ status: 'failed', code: 'commitment_marker_pending' });
    expect(statusOf(r2, 'deletion_journal')).toMatchObject({ status: 'failed', code: 'deletion_journal_commitment_marker_pending' });
    // A value whose copy is missing.
    const w3 = await world();
    await tamper(w3.db, 'user_preferences', 'UPDATE user_preferences SET text_ct = NULL WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)');
    await w3.stop();
    expect(statusOf(await commitmentPreflight(w3.env(), { recoveryKey: w3.rk }), 'encrypted_records')).toMatchObject({ status: 'failed', code: 'verification_failed' });
    // Already committed (synthetic).
    const w4 = await world();
    await syntheticCommit(w4.db, w4.auditKeys, w4.clock.now());
    await w4.stop();
    const r4 = await commitmentPreflight(w4.env(), { recoveryKey: w4.rk });
    expect(statusOf(r4, 'not_committed')).toMatchObject({ status: 'failed', code: 'already_committed' });
    expect(statusOf(r4, 'commitment_evidence').status).toBe('failed');
  });

  it('wrong or missing wrapping key, a state other than verified, an unresolved restore, an unsupported platform -> not ready', async () => {
    const w = await readyWorld();
    const noWrap = await commitmentPreflight(w.env({ config: { contentWrapKeys: [] } }), { recoveryKey: w.rk });
    expect(statusOf(noWrap, 'wrapping_keys')).toMatchObject({ status: 'failed', code: 'wrapping_key_not_configured' });
    expect(statusOf(noWrap, 'encrypted_records')).toMatchObject({ status: 'unavailable', code: 'keys_unavailable' });
    const wrongWrap = await commitmentPreflight(w.env({ config: { contentWrapKeys: [{ id: 'w9', secret: b64() }] } }), { recoveryKey: w.rk });
    expect(statusOf(wrongWrap, 'wrapping_keys').status).toBe('failed');
    const mac = await commitmentPreflight(w.env({ platform: 'darwin' }), { recoveryKey: w.rk });
    expect(statusOf(mac, 'platform')).toMatchObject({ status: 'unavailable', code: 'unsupported_platform' });
    expect(statusOf(mac, 'backup')).toMatchObject({ status: 'unavailable', code: 'unsupported_platform' });
    expect(mac.ready).toBe(false);
    writeFileSync(`${w.dbPath}.restore-00000000-0000-0000-0000-000000000000.tmp`, 'x');
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'no_unresolved_recovery')).toMatchObject({ status: 'failed', code: 'restore_not_resolved' });
    rmSync(`${w.dbPath}.restore-00000000-0000-0000-0000-000000000000.tmp`);
    const w2 = await world();
    await startBackfill(w2.bctx(), await w2.keys());
    await w2.stop();
    expect(statusOf(await commitmentPreflight(w2.env(), { recoveryKey: w2.rk }), 'encryption_state')).toMatchObject({ status: 'failed', code: 'state_backfilling' });
    // No database at all: everything that needs it is unavailable.
    const gone = await commitmentPreflight(w.env({ config: { databasePath: join(w.dir, 'missing.db') } }), { recoveryKey: w.rk });
    expect(statusOf(gone, 'database')).toMatchObject({ status: 'failed', code: 'no_database' });
    expect(statusOf(gone, 'encrypted_records')).toMatchObject({ status: 'unavailable', code: 'no_database' });
  });

  it('the host command: refuses without a terminal or the password; prints statuses and codes only; changes nothing', async () => {
    const w = await readyWorld();
    const before = fileState(w);
    const run = async (interactive: boolean, answers: string[]) => {
      const out: string[] = [];
      const outcome = await runPreflightCommand({
        env: w.env(),
        interactive,
        io: { write: (t) => void out.push(t), prompt: async () => answers.shift() ?? '' },
        checkOwnerPassword: async (pw) => pw === PASSWORD,
        lock: () => ({ release: () => undefined }),
        decodeRecoveryKey,
      });
      return { outcome, out: out.join('') };
    };
    const nonInteractive = await run(false, [PASSWORD, '']);
    expect(nonInteractive).toEqual({ outcome: 'refused', out: 'Refused: not_interactive\n' });
    expect((await run(true, ['wrong'])).outcome).toBe('refused');
    const skipped = await run(true, [PASSWORD, '']);
    expect(skipped.outcome).toBe('not_ready');
    expect(skipped.out).toMatch(/UNAVAILABLE recovery_key \(recovery_key_not_provided\)/);
    const ready = await run(true, [PASSWORD, await encodeRecoveryKey(w.rk)]);
    expect(ready.outcome, ready.out).toBe('ready');
    expect(ready.out).toMatch(/READY: every precondition holds\. Nothing was changed\./);
    expect(ready.out).not.toMatch(/Synthetic|owner@example|hmac:v1/);
    expect(fileState(w)).toEqual(before);
    expect(readdirSync(w.config.backup.dir).some((f) => f.startsWith('.verify-'))).toBe(false);
  });
});

// ---- targeted cases (each safeguard on its own) ---------------------------------------------------------------------

describe('F10.12 Stage C prep part 3: each safeguard on its own', () => {
  it('re-key stops on a row of another owner, and on a non-canonical email (never re-keyed into a "valid" hash)', async () => {
    const w = await world();
    await w.rotate();
    await tamper(w.db, 'memories', "UPDATE memories SET user_id = 'someone-else' WHERE id = ?", [w.m1.id], { foreignKeysOff: true });
    const e1 = await rekeyKeyedHashes(w.bctx(), await w.keys(), { batchSize: 1000 }).then(() => null, (x: unknown) => x);
    expect(await stopped(e1)).toBe('foreign_owner');
    const w2 = await world();
    await w2.rotate();
    await tamper(w2.db, 'users', "UPDATE users SET email = 'Owner@Example.Test'");
    const e2 = await rekeyKeyedHashes(w2.bctx(), await w2.keys()).then(() => null, (x: unknown) => x);
    expect(await stopped(e2)).toBe('non_canonical_value');
  });

  it('an approval moves only with its action: if the action changed meanwhile, the approval keeps what it had', async () => {
    const w = await world();
    await w.rotate();
    const keys = await w.keys();
    const before = (await w.db.first<{ payload_mac: string }>('SELECT payload_mac FROM action_approvals WHERE action_id = ?', [w.a1.id]))!.payload_mac;
    const db = w.db;
    const racing = Object.create(db) as Database;
    let raced = false;
    racing.batch = async (stmts) => {
      if (!raced && stmts.some((x) => /UPDATE action_requests SET payload_mac/.test(x.sql))) {
        raced = true;
        // The action's payload changes meanwhile (its new hash under the current version).
        const row = (await db.first<{ type: string; resource: string }>('SELECT type, resource FROM action_requests WHERE id = ?', [w.a1.id]))!;
        const payload = JSON.stringify({ text: 'Synthetic changed meanwhile' });
        const mac = await keyedHashFor(keys, keyedHashSpecOf('action_requests', 'payload_mac'), w.ownerId, JSON.stringify([row.type, row.resource, payload]));
        await tamper(db, 'action_requests', 'UPDATE action_requests SET payload = ?, payload_mac = ? WHERE id = ?', [payload, mac, w.a1.id]);
      }
      return db.batch(stmts);
    };
    await rekeyKeyedHashes({ ...w.bctx(), db: racing }, keys);
    expect(raced).toBe(true);
    expect((await db.first<{ payload_mac: string }>('SELECT payload_mac FROM action_approvals WHERE action_id = ?', [w.a1.id]))!.payload_mac).toBe(before);
  });

  it('a run that leaves an older hash behind (its copy changed meanwhile) is NOT recorded as completed; the next run finishes it', async () => {
    const w = await world();
    await commitAndPurge(w);
    await w.rotate();
    const keys = await w.keys();
    const db = w.db;
    const racing = Object.create(db) as Database;
    let raced = false;
    racing.batch = async (stmts) => {
      if (!raced && stmts.some((x) => /UPDATE memories SET subject_mac/.test(x.sql))) {
        raced = true;
        const v = (await db.first<{ version: number }>('SELECT version FROM memories WHERE id = ?', [w.m1.id]))!.version;
        const again = await encryptForField(keys, FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'subject')!, { rowId: w.m1.id, ownerId: w.ownerId, recordVersion: v }, 'owner');
        await tamper(db, 'memories', 'UPDATE memories SET subject_ct = ? WHERE id = ?', [again, w.m1.id]);
      }
      return db.batch(stmts);
    };
    const r = await rekeyKeyedHashes({ ...w.bctx(), db: racing }, keys);
    expect(r).toMatchObject({ finished: false, concurrent: 1 });
    expect((await pendingRekey(db))!.runId).toBe(r.runId);
    expect(await hashesNotOnCurrentVersion(db, keys)).toEqual({ 'memories.subject_mac': 1 });
    expect(await rekeyKeyedHashes(w.bctx(), keys)).toMatchObject({ runId: r.runId, resumed: true, finished: true });
    expect(await pendingRekey(db)).toBeNull();
  });

  it('preflight: a pending or unknown migration, or a broken foreign key, makes it NOT ready', async () => {
    const w = await readyWorld();
    await w.start();
    const last = (await w.db.first<{ name: string }>('SELECT name FROM _migrations ORDER BY name DESC LIMIT 1'))!.name;
    await w.db.run('DELETE FROM _migrations WHERE name = ?', [last]);
    await w.stop();
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'schema')).toMatchObject({ status: 'failed', code: 'migrations_pending' });
    await w.start();
    await w.db.run("INSERT INTO _migrations (name, applied_at) VALUES (?, 'x')", [last]);
    await w.db.run("INSERT INTO _migrations (name, applied_at) VALUES ('9999_unknown.sql', 'x')");
    await w.stop();
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'schema')).toMatchObject({ status: 'failed', code: 'unknown_migrations_applied' });
    const w2 = await readyWorld();
    await w2.start();
    await tamper(w2.db, 'user_preferences', "UPDATE user_preferences SET user_id = 'ghost' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)", [], { foreignKeysOff: true });
    await w2.stop();
    expect(statusOf(await commitmentPreflight(w2.env(), { recoveryKey: w2.rk }), 'integrity')).toMatchObject({ status: 'failed', code: 'foreign_key_check_failed' });
  });

  it('preflight: a new wrapping key configured but the keys not yet wrapped under it -> failed', async () => {
    const w = await readyWorld();
    const r = await commitmentPreflight(w.env({ config: { contentWrapKeys: [{ id: 'w2', secret: b64() }, ...w.config.contentWrapKeys] } }), { recoveryKey: w.rk });
    expect(statusOf(r, 'wrapping_keys')).toMatchObject({ status: 'failed', code: 'server_copy_missing_under_current_wrapping_key' });
  });

  it('preflight: the journal changed after the backup, or the backup does not authenticate -> backup failed', async () => {
    const w = await readyWorld();
    const jdb = SqliteDatabase.open(w.jpath);
    const { DeletionJournal } = await import('../src/journal/deletion-journal');
    await new DeletionJournal(jdb, [J1]).append({ kind: 'preference', recordId: 'pref-synthetic', ownerId: w.ownerId, phase: 'intent', deletedAt: w.clock.now() });
    await jdb.close();
    expect(statusOf(await commitmentPreflight(w.env(), { recoveryKey: w.rk }), 'backup')).toMatchObject({ status: 'failed', code: 'journal_backup_not_current' });
    const w2 = await readyWorld();
    const set = readdirSync(w2.config.backup.dir).find((f) => /^\d{8}T/.test(f))!;
    const file = join(w2.config.backup.dir, set, 'primary.db.enc');
    const bytes = readFileSync(file);
    bytes[bytes.length - 10] = (bytes[bytes.length - 10] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    expect(statusOf(await commitmentPreflight(w2.env(), { recoveryKey: w2.rk }), 'backup')).toMatchObject({ status: 'failed', code: 'backup_tampered' });
  });
});
