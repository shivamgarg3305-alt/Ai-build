// F10.12 Stage C part 4: the IRREVERSIBLE commitment and plaintext purge (crypto/commit.ts), exercised end to end on
// SYNTHETIC DATA ONLY, in throwaway temporary databases created by these tests. Synthetic content carries ZQXSYN so the
// byte scans can prove nothing of it survives in the database files.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimRequest, requestHash, requestInput } from '../src/assistant/exchange-requests';
import { addPreference } from '../src/assistant/store';
import { verifyAuditChain } from '../src/auth/audit';
import { createBackup, listBackups, readSet, setupBackupKeys, type BackupEnv } from '../src/crypto/backup';
import { BackupError } from '../src/crypto/backup-format';
import { byteScan, COMMIT_CONFIRM, PURGE_EVENTS, purgePlaintext, PurgeStopped, remainingPlaintext, runCommitCommand } from '../src/crypto/commit';
import { commitmentVerdict } from '../src/crypto/commitment';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { encryptForField, FIELD_REGISTRY, hashesNotOnCurrentVersion, readEncryptedField, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { addKeyVersion, initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { decodeRecoveryKey, encodeRecoveryKey, generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import { restoreBackup } from '../src/crypto/restore';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import type { DeletionJournal } from '../src/journal/deletion-journal';
import { acquireMaintenanceLock, LockError } from '../src/journal/locks';
import { JOURNAL_MIGRATIONS_DIR, openNodeJournal } from '../src/journal/node-journal';
import { migrateSqlite } from '../src/db/migrate-node';
import { addVersion, createEntity, createLink } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory } from '../src/memory/vault';
import { CSRF_HEADERS, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

// Several file-backed worlds per test: near vitest's 5s default alone, over it under a parallel full run.
vi.setConfig({ testTimeout: 120_000 });
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const START = Date.parse('2026-12-09T09:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const b64 = () => toBase64Url(randomKeyBytes());
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'ZQXSYN source' } };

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
  const dir = mkdtempSync(join(tmpdir(), 'evie-c4-'));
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
  const m1 = (await createMemory(vctx(), { category: 'fact', content: 'ZQXSYN memory', subject: 'owner', attribute: 'colour', evidence, status: 'active', change: 'created' })).memory;
  await correctMemory(vctx(), m1.id, { content: 'ZQXSYN memory corrected', reason: 'synthetic reason', evidence });
  const m2 = (await createMemory(vctx(), { category: 'fact', content: 'ZQXSYN memory two', evidence, status: 'active', change: 'created' })).memory;
  const m3 = (await createMemory(vctx(), { category: 'fact', content: 'ZQXSYN memory erased', evidence, status: 'active', change: 'created' })).memory;
  const e1 = (await createEntity(vctx(), { type: 'person', title: 'ZQXSYN person', note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(vctx(), { type: 'place', title: 'ZQXSYN place', evidence })).entity;
  await addVersion(vctx(), e1.id, { change: 'corrected', title: 'ZQXSYN person corrected', evidence });
  await createLink(vctx(), { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  await addPreference(app.db, ownerId, 'ZQXSYN preference', clock.now());
  await deleteMemory(vctx(), m3.id);
  expect((await json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  for (const capability of ['prepare', 'execute']) expect((await json('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
  const a1 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'ZQXSYN approved' } })).body!['action'];
  const s1 = (await json('POST', `/actions/${a1.id}/submit`)).body!['action'];
  expect((await json('POST', `/actions/${a1.id}/approve`, { approvalToken: s1.approvalToken })).status).toBe(200);
  const a2 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'ZQXSYN waiting' } })).body!['action'];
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

/** Every non-empty plaintext value of the inventory, keyed by table.column:rowid (the expected values after the purge). */
async function plaintextSnapshot(db: Database) {
  const out = new Map<string, string>();
  for (const s of FIELD_REGISTRY) {
    for (const r of await db.all<{ rid: number; v: string | null; ct: string | null }>(`SELECT rowid AS rid, ${s.column} AS v, ${s.ctColumn} AS ct FROM ${s.table}`)) {
      if (r.v !== null && r.v !== '' && !(r.ct === null && r.v === '{}')) out.set(`${s.table}.${s.column}:${r.rid}`, r.v);
    }
  }
  return out;
}
/** The same keys, read back from the encrypted copies alone. */
async function decryptedSnapshot(db: Database, keys: Awaited<ReturnType<World['keys']>>) {
  const out = new Map<string, string>();
  for (const s of FIELD_REGISTRY) {
    const version = s.versionColumn ?? 'NULL';
    for (const r of await db.all<{ rid: number; id: string; owner: string; ver: number | null; ct: string | null }>(`SELECT rowid AS rid, ${s.idColumn} AS id, ${s.ownerColumn} AS owner, ${version} AS ver, ${s.ctColumn} AS ct FROM ${s.table} WHERE ${s.ctColumn} IS NOT NULL`)) {
      out.set(`${s.table}.${s.column}:${r.rid}`, await readEncryptedField(keys, s, { rowId: r.id, ownerId: r.owner, recordVersion: r.ver }, r.ct!));
    }
  }
  return out;
}
/** Runs the command with typed answers (password, recovery key, confirmation) under the REAL maintenance lock. */
async function commitCommand(w: World, answers: string[], over: { hook?: (p: string) => void; lock?: () => never; interactive?: boolean; batchSize?: number; env?: BackupEnv } = {}) {
  const out: string[] = [];
  const env = over.env ?? { ...w.env(), ...(over.hook ? { hook: over.hook } : {}) };
  const outcome = await runCommitCommand({
    env,
    interactive: over.interactive ?? true,
    io: { write: (t) => void out.push(t), prompt: async () => answers.shift() ?? '' },
    checkOwnerPassword: async (pw) => pw === PASSWORD,
    lock: over.lock ?? (() => acquireMaintenanceLock(w.jpath, w.dbPath)),
    decodeRecoveryKey,
    ...(over.batchSize ? { batchSize: over.batchSize } : {}),
  });
  return { outcome, out: out.join('') };
}
const answersFor = async (w: World) => [PASSWORD, await encodeRecoveryKey(w.rk), COMMIT_CONFIRM];
/** Read-only look at the committed state, the server stopped. */
async function inspect(w: World, fn: (db: SqliteDatabase, journal: DeletionJournal) => Promise<void>) {
  const db = SqliteDatabase.open(w.dbPath);
  const journal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: w.jpath } }))!;
  try {
    await fn(db, journal);
  } finally {
    await db.close();
    await (journal.db as SqliteDatabase).close();
  }
}
const commitRows = async (db: Database) => (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM encryption_commitment'))!.n;
const backups = (w: World) => listBackups(w.env(), 'primary').filter((b) => b.complete).length;

describe('F10.12 Stage C part 4: the commitment and purge, end to end (synthetic)', () => {
  it('commits, purges exactly the inventory, keeps every value in its copy, and the application keeps working', async () => {
    const w = await world();
    // Two exchange requests: one past its 7-day retention by commitment time, one still inside it.
    await claimRequest(w.db, w.ownerId, 'req-old-0000001', await requestHash(undefined, 'ZQXSYN old'), w.clock.now(), 5 * MIN, requestInput(undefined, 'ZQXSYN old'));
    w.clock.advance(8 * DAY);
    await claimRequest(w.db, w.ownerId, 'req-new-0000001', await requestHash(undefined, 'ZQXSYN new'), w.clock.now(), 5 * MIN, requestInput(undefined, 'ZQXSYN new'));
    const expected = await plaintextSnapshot(w.db);
    expect(expected.size).toBeGreaterThan(40);
    const rowsBefore = await w.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const counts = async (db: Database) => Object.fromEntries(await Promise.all(rowsBefore.map(async (t) => [t.name, (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t.name}"`))!.n])));
    const countsBefore = await counts(w.db);
    const keyVersions = await w.db.all('SELECT purpose, version, kcv FROM content_key_versions ORDER BY purpose, seq');
    await w.stop();
    const before = backups(w);
    const r = await commitCommand(w, await answersFor(w));
    expect(r.outcome, r.out).toBe('completed');
    expect(r.out).not.toMatch(/ZQXSYN|owner@example|hmac:v1|enc:v1/);
    expect(backups(w)).toBe(before + 2); // the pre-commitment backup and the post-commitment anchor; none deleted
    await inspect(w, async (db, journal) => {
      expect(await commitRows(db)).toBe(1);
      expect(await commitmentVerdict(db, await journal.entries())).toMatchObject({ state: 'committed', generation: 1 });
      // Exactly the inventory is purged: nothing left but the request hash still inside retention.
      expect(await remainingPlaintext(db, w.clock.now())).toEqual({ remaining: {}, retained: 1 });
      // No row added or removed (except audit entries); every value is in its copy, byte for byte.
      const after = await counts(db);
      for (const [t, n] of Object.entries(countsBefore)) if (t !== 'audit_logs' && t !== 'audit_chain_head') expect(after[t], t).toBe(t === 'encryption_commitment' ? Number(n) + 1 : n);
      const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
      const decrypted = await decryptedSnapshot(db, keys);
      for (const [k, v] of expected) expect(decrypted.get(k), k).toBe(v);
      const v = await verifyBackfill({ db, auditKeys: w.auditKeys, userId: w.ownerId, now: w.clock.now() }, keys, { promote: false });
      expect(v.ok && v.committed).toBe(true);
      expect(v.fields.reduce((n, f) => n + f.purged, 0)).toBe(expected.size);
      expect(await hashesNotOnCurrentVersion(db, keys)).toEqual({});
      expect((await verifyAuditChain(db, w.auditKeys)).status).toBe('verified');
      expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
      // Keys and recovery material untouched.
      expect(await db.all('SELECT purpose, version, kcv FROM content_key_versions ORDER BY purpose, seq')).toEqual(keyVersions);
      // Audited with counts only.
      const audit = await db.all<{ event: string; metadata: string }>('SELECT event, metadata FROM audit_logs WHERE event LIKE ? OR event = ?', ['encryption.purge%', 'encryption.commitment_marker']);
      expect(audit.map((a) => a.event)).toContain(PURGE_EVENTS.completed);
      expect(audit.map((a) => a.metadata).join('\n')).not.toMatch(/ZQXSYN|owner@example/);
    });
    // Nothing of the synthetic content survives in the database files (byte scan), the journal or the backup metadata.
    for (const f of [w.dbPath, `${w.dbPath}-wal`, w.jpath]) if (existsSync(f)) expect(readFileSync(f).includes('ZQXSYN'), f).toBe(false);
    // The application, through its encrypted reads only.
    await w.start();
    expect(await w.login()).toBe(200);
    const mems = (await w.json('GET', '/memories')).body!;
    expect(JSON.stringify(mems)).toContain('ZQXSYN memory corrected');
    expect((await w.json('POST', '/memories', { category: 'fact', content: 'ZQXSYN memory two', evidence: { kind: 'owner_stated', confidence: 'high' } })).status).toBe(409);
    expect(JSON.stringify((await w.json('GET', `/life/entities/${w.e1.id}`)).body)).toContain('ZQXSYN person corrected');
    expect((await w.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    // (Identity through the keyed hash: nothing is imported twice. The mock calendar's dates follow the clock, which this
    // test moved 8 days, so an item may legitimately come back changed.)
    const imp = (await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body!;
    expect(imp['imported']).toBe(0);
    expect(imp['unchanged'] + imp['updated']).toBe(5);
    // Erasure after commitment writes the fixed tombstone ('' and '{}'): never counted as plaintext.
    expect((await w.json('DELETE', `/memories/${w.m2.id}`)).status).toBe(204);
    expect(await w.db.first('SELECT content, metadata FROM memories WHERE id = ?', [w.m2.id])).toEqual({ content: '', metadata: '{}' });
    expect((await remainingPlaintext(w.db, w.clock.now())).remaining).toEqual({});
    // New writes store no plaintext; a plaintext write in SQL is refused by the database itself.
    const p = await addPreference(w.db, w.ownerId, 'ZQXSYN after commitment', w.clock.now());
    expect(await w.db.first('SELECT text FROM user_preferences WHERE id = ?', [p.id])).toEqual({ text: null });
    await expect(w.db.run("UPDATE memories SET content = 'ZQXSYN back' WHERE id = ?", [w.m1.id])).rejects.toThrow(/dual_write_required|plaintext_after_commitment/);
    await expect(w.db.run("UPDATE memories SET search_text = 'zqxsyn back' WHERE id = ?", [w.m1.id])).rejects.toThrow(/plaintext_after_commitment|dual_write_required/);
    await expect(w.db.run("INSERT INTO user_preferences (id, user_id, text, created_at, text_ct) VALUES ('p-x', ?, 'ZQXSYN', 'now', NULL)", [w.ownerId])).rejects.toThrow(/dual_write_required|CHECK|plaintext_after_commitment/);
    // Running the command again: already committed and purged; it verifies, scrubs and backs up again, changing no data.
    await w.stop();
    const again = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)]);
    expect(again.outcome, again.out).toBe('completed');
    expect(again.out).toMatch(/already committed/);
  });

  it('after commitment: the post-commitment backup verifies and restores; a pre-commitment backup is refused', async () => {
    const w = await world();
    await w.stop();
    const pre = await createBackup(w.env());
    const r = await commitCommand(w, await answersFor(w));
    expect(r.outcome, r.out).toBe('completed');
    // The anchor: the backup whose manifest records the commitment (sets taken within one second are not ordered by id).
    const anchor = listBackups(w.env(), 'primary').filter((b) => b.complete && readSet(w.env(), 'primary', b.id).manifest['commitment']?.committed === true)[0]!;
    expect(anchor).toBeTruthy();
    await expect(restoreBackup(w.env(), { backupId: pre.primary.id })).rejects.toMatchObject({ code: 'backup_precedes_commitment' });
    const rep = await restoreBackup(w.env(), { backupId: anchor.id });
    expect(rep).toMatchObject({ encryption: 'verified', gate: null });
    await inspect(w, async (db) => {
      expect(await commitRows(db)).toBe(1);
      expect((await remainingPlaintext(db, w.clock.now())).remaining).toEqual({});
    });
    await w.start();
    expect(await w.login()).toBe(200);
    // A separate restore drill: the anchor restored into a NEW location with its own journal backup (live files lost).
    await w.stop();
    for (const p of [w.dbPath, w.jpath]) for (const s of ['', '-wal', '-shm']) rmSync(`${p}${s}`, { force: true });
    const rep2 = await restoreBackup(w.env(), { backupId: anchor.id, journalBackupId: anchor.id });
    expect(rep2).toMatchObject({ journalSource: 'backup', encryption: 'verified' });
    await inspect(w, async (db, journal) => expect(await commitmentVerdict(db, await journal.entries())).toMatchObject({ state: 'committed' }));
  });
});

describe('F10.12 Stage C part 4: controlled actions after the purge', () => {
  it('an action awaiting approval (its payload purged) is approved and executed through its keyed hash', async () => {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w))).outcome).toBe('completed');
    await w.start();
    expect(await w.login()).toBe(200);
    await inspectLive(w);
    const ok = await w.json('POST', `/actions/${w.waiting.id}/approve`, { approvalToken: w.waiting.approvalToken });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const exec = await w.json('POST', `/actions/${w.waiting.id}/execute`, { approvalId: ok.body!['action'].approval.id });
    expect(exec.status, JSON.stringify(exec.body)).toBe(200);
    expect(exec.body!['action'].status).toBe('completed');
    // Its effect (a new preference) is stored ciphertext-only.
    expect((await w.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM user_preferences WHERE text IS NOT NULL AND text <> ''"))!.n).toBe(0);
  });
});

/** The running app's database has no plaintext in the inventory. */
async function inspectLive(w: World) {
  expect((await remainingPlaintext(w.db, w.clock.now())).remaining).toEqual({});
}

describe('F10.12 Stage C part 4: refusals before anything irreversible', () => {
  it('no terminal, wrong password, no or wrong recovery key, wrong confirmation, server running: nothing is committed', async () => {
    const w = await world();
    await w.stop();
    const before = readFileSync(w.dbPath);
    const cases: [string, Awaited<ReturnType<typeof commitCommand>>, string][] = [
      ['terminal', await commitCommand(w, await answersFor(w), { interactive: false }), 'Refused: not_interactive'],
      ['password', await commitCommand(w, ['wrong', await encodeRecoveryKey(w.rk), COMMIT_CONFIRM]), 'Refused: authentication_failed'],
      ['no key', await commitCommand(w, [PASSWORD, '', COMMIT_CONFIRM]), 'Refused: recovery_key_required'],
      ['wrong key', await commitCommand(w, [PASSWORD, await encodeRecoveryKey(generateRecoveryKey()), COMMIT_CONFIRM]), 'Refused: recovery_key_wrong'],
      ['server', await commitCommand(w, await answersFor(w), { lock: () => { throw new LockError('server_running'); } }), 'Refused: server_running'],
    ];
    for (const [name, r, text] of cases) expect(r.out, name).toContain(text);
    const cancelled = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk), 'yes']);
    expect(cancelled.outcome).toBe('cancelled');
    expect(readFileSync(w.dbPath).equals(before)).toBe(true);
    expect(backups(w)).toBe(0);
    await inspect(w, async (db, journal) => {
      expect(await commitRows(db)).toBe(0);
      expect(await journal.commitmentMarkers()).toEqual([]);
    });
  });

  it('a preflight that is not ready (an older key version) refuses before any marker; the data is untouched', async () => {
    const w = await world();
    await w.rotate();
    const snapshot = await plaintextSnapshot(w.db);
    await w.stop();
    const r = await commitCommand(w, await answersFor(w));
    expect(r.outcome).toBe('refused');
    expect(r.out).toMatch(/FAILED keyed_hash_versions \(older_key_version_present\)|keyed_hash_versions \(older_key_version_present\)/);
    expect(r.out).toContain('Refused: preflight_not_ready');
    await inspect(w, async (db, journal) => {
      expect(await commitRows(db)).toBe(0);
      expect(await journal.commitmentMarkers()).toEqual([]);
      expect(await plaintextSnapshot(db)).toEqual(snapshot);
    });
  });
});

describe('F10.12 Stage C part 4: interruption and recovery', () => {
  const crashAt = (point: string, nth = 1) => {
    let n = 0;
    return (p: string) => {
      if (p === point && ++n === nth) throw new Error(`synthetic crash at ${point}`);
    };
  };

  it('a crash before the marker leaves nothing committed; running again commits and purges', async () => {
    const w = await world();
    await w.stop();
    const r = await commitCommand(w, await answersFor(w), { hook: crashAt('commit_before_marker') });
    expect(r.outcome).toBe('refused');
    await inspect(w, async (db, journal) => {
      expect(await commitRows(db)).toBe(0);
      expect(await journal.commitmentMarkers()).toEqual([]);
    });
    expect((await commitCommand(w, await answersFor(w))).outcome).toBe('completed');
  });

  it('a crash between the journal marker and the database: PENDING, every write refused, completed by running again', async () => {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w), { hook: crashAt('commit_after_marker') })).outcome).toBe('refused');
    await inspect(w, async (db, journal) => {
      expect(await commitRows(db)).toBe(0);
      expect(await commitmentVerdict(db, await journal.entries())).toMatchObject({ state: 'pending' });
    });
    await w.start();
    await expect(addPreference(w.db, w.ownerId, 'ZQXSYN refused', w.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    await w.stop();
    // Without a verified backup of exactly this state, completion is refused.
    const keep = join(w.dir, 'backups-aside');
    // (moved aside, never deleted)
    const { renameSync } = await import('node:fs');
    renameSync(w.config.backup.dir, keep);
    mkdirSync(w.config.backup.dir, { recursive: true });
    copyFileSync(join(keep, 'backup-keys.json'), join(w.config.backup.dir, 'backup-keys.json'));
    const refused = await commitCommand(w, await answersFor(w));
    expect(refused.out).toMatch(/Refused: (no_backup_of_this_state|preflight_backup_no_backup)/);
    rmSync(w.config.backup.dir, { recursive: true });
    renameSync(keep, w.config.backup.dir);
    const done = await commitCommand(w, await answersFor(w));
    expect(done.outcome, done.out).toBe('completed');
    expect(done.out).toMatch(/completed after an interruption/);
    await inspect(w, async (db, journal) => expect(await commitmentVerdict(db, await journal.entries())).toMatchObject({ state: 'committed', generation: 1 }));
  });

  it('a crash after the commitment, and one in the middle of the purge: running again resumes it to completion', async () => {
    for (const hook of [crashAt('commit_after_commit'), crashAt('purge_after_batch', 2), crashAt('commit_before_scrub')]) {
      const w = await world();
      const expected = await plaintextSnapshot(w.db);
      await w.stop();
      expect((await commitCommand(w, await answersFor(w), { hook, batchSize: 2 })).outcome).toBe('refused');
      await inspect(w, async (db) => expect(await commitRows(db)).toBe(1));
      // Resuming needs only the password and the recovery key (commitment already happened).
      const r = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)], { batchSize: 2 });
      expect(r.outcome, r.out).toBe('completed');
      await inspect(w, async (db) => {
        expect((await remainingPlaintext(db, w.clock.now())).remaining).toEqual({});
        const decrypted = await decryptedSnapshot(db, await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys }));
        for (const [k, v] of expected) expect(decrypted.get(k), k).toBe(v);
        expect((await db.all("SELECT id FROM audit_logs WHERE event = ?", [PURGE_EVENTS.completed])).length).toBe(1);
      });
    }
  });
});

describe('F10.12 Stage C part 4: tampering, keys and evidence after commitment', () => {
  /** A world committed but not yet purged (crash right after the commitment). */
  async function committedNotPurged() {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w), { hook: (p) => { if (p === 'commit_after_commit') throw new Error('stop here'); } })).outcome).toBe('refused');
    return w;
  }

  it('a tampered copy, or a valid copy of another value, stops the purge with that row untouched', async () => {
    for (const kind of ['unreadable', 'mismatch'] as const) {
      const w = await committedNotPurged();
      const db = SqliteDatabase.open(w.dbPath);
      const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
      const pref = (await db.first<{ id: string; text: string }>('SELECT id, text FROM user_preferences LIMIT 1'))!;
      const spec = FIELD_REGISTRY.find((f) => f.table === 'user_preferences' && f.column === 'text')!;
      const ct = kind === 'unreadable' ? 'enc:v1:AAAA' : await encryptForField(keys, spec, { rowId: pref.id, ownerId: w.ownerId, recordVersion: null }, 'ZQXSYN something else');
      await tamper(db, 'user_preferences', 'UPDATE user_preferences SET text_ct = ? WHERE id = ?', [ct, pref.id]);
      await db.close();
      const r = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)]);
      expect(r.outcome).toBe('stopped');
      expect(r.out).toContain(`Stopped: copy_${kind} in user_preferences.text; rows: ${pref.id}`);
      await inspect(w, async (db2) => expect((await db2.first<{ text: string }>('SELECT text FROM user_preferences WHERE id = ?', [pref.id]))!.text).toBe(pref.text));
    }
  });

  it('missing wrapping key, wrong recovery key, or a stale journal (commitment evidence wrong): refused, nothing purged', async () => {
    const w = await committedNotPurged();
    const noWrap = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)], { env: { ...w.env(), config: { ...w.config, contentWrapKeys: [] } } });
    expect(noWrap.out).toContain('Refused: wrapping_key_not_configured');
    const wrongKey = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(generateRecoveryKey())]);
    expect(wrongKey.out).toContain('Refused: recovery_key_wrong');
    // The journal replaced by an older copy without the marker.
    const w2 = await world();
    await w2.stop();
    copyFileSync(w2.jpath, join(w2.dir, 'journal-precommit.db'));
    expect((await commitCommand(w2, await answersFor(w2), { hook: (p) => { if (p === 'commit_after_commit') throw new Error('stop'); } })).outcome).toBe('refused');
    for (const s of ['-wal', '-shm']) rmSync(`${w2.jpath}${s}`, { force: true });
    copyFileSync(join(w2.dir, 'journal-precommit.db'), w2.jpath);
    const stale = await commitCommand(w2, [PASSWORD, await encodeRecoveryKey(w2.rk)]);
    expect(stale.out).toContain('Refused: commitment_marker_missing');
    await inspect(w2, async (db) => expect(Object.keys((await remainingPlaintext(db, w2.clock.now())).remaining).length).toBeGreaterThan(5));
  });

  it('purgePlaintext itself refuses an uncommitted database and a row of another owner', async () => {
    const w = await world();
    const keys = await w.keys();
    const ctx = { db: w.db, auditKeys: w.auditKeys, userId: w.ownerId, now: w.clock.now() };
    await expect(purgePlaintext(ctx, keys)).rejects.toMatchObject({ code: 'not_committed' });
    await w.stop();
    const w2 = await committedNotPurged();
    const db = SqliteDatabase.open(w2.dbPath);
    await tamper(db, 'memories', "UPDATE memories SET user_id = 'someone-else' WHERE id = ?", [w2.m1.id], { foreignKeysOff: true });
    const e = await purgePlaintext({ db, auditKeys: w2.auditKeys, userId: w2.ownerId, now: w2.clock.now() }, await loadKeyHierarchy({ db, userId: w2.ownerId, wrapKeys: w2.wrapKeys })).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(PurgeStopped);
    expect((e as PurgeStopped).code).toBe('foreign_owner');
    await db.close();
  });

  it('the byte scan finds a value that is still in the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-c4-scan-'));
    temps.push(dir);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'a'), Buffer.from('xxZQXSYN-remnantxx'));
    expect(byteScan([join(dir, 'a'), join(dir, 'missing')], [Buffer.from('ZQXSYN-remnant'), Buffer.from('absent-value')])).toBe(1);
    expect(readdirSync(dir)).toEqual(['a']);
    expect(BackupError).toBeTruthy();
  });
});

describe('F10.12 Stage C part 4: each safeguard on its own', () => {
  async function committedNotPurged() {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w), { hook: (p) => { if (p === 'commit_after_commit') throw new Error('stop here'); } })).outcome).toBe('refused');
    return w;
  }
  const purgeCtx = (w: World, db: Database) => ({ db, auditKeys: w.auditKeys, userId: w.ownerId, now: w.clock.now() });

  it('a row that changes between the read and the write is never purged: the purge stops (row_changed)', async () => {
    const w = await committedNotPurged();
    const db = SqliteDatabase.open(w.dbPath);
    const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
    const pref = (await db.first<{ id: string }>('SELECT id FROM user_preferences LIMIT 1'))!;
    const racing = Object.create(db) as Database;
    let raced = false;
    racing.batch = async (stmts) => {
      if (!raced && stmts.some((x) => /UPDATE user_preferences SET text = NULL/.test(x.sql))) {
        raced = true;
        await tamper(db, 'user_preferences', "UPDATE user_preferences SET text = 'ZQXSYN changed meanwhile' WHERE id = ?", [pref.id]);
      }
      return db.batch(stmts);
    };
    const e = await purgePlaintext(purgeCtx(w, racing), keys).then(() => null, (x: unknown) => x);
    expect(raced).toBe(true);
    expect((e as PurgeStopped).code).toBe('row_changed');
    expect((await db.first<{ text: string }>('SELECT text FROM user_preferences WHERE id = ?', [pref.id]))!.text).toBe('ZQXSYN changed meanwhile');
    await db.close();
  });

  it('a value whose copy is missing stops the purge (copy_missing), never purged into nothing', async () => {
    const w = await committedNotPurged();
    const db = SqliteDatabase.open(w.dbPath);
    const pref = (await db.first<{ id: string; text: string }>('SELECT id, text FROM user_preferences LIMIT 1'))!;
    await tamper(db, 'user_preferences', 'UPDATE user_preferences SET text_ct = NULL WHERE id = ?', [pref.id]);
    const e = await purgePlaintext(purgeCtx(w, db), await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys })).then(() => null, (x: unknown) => x);
    expect((e as PurgeStopped).code).toBe('copy_missing');
    expect((e as PurgeStopped).rowIds).toEqual([pref.id]);
    expect((await db.first<{ text: string }>('SELECT text FROM user_preferences WHERE id = ?', [pref.id]))!.text).toBe(pref.text);
    await db.close();
  });

  it('remainingPlaintext counts derived plaintext too; verifyPurged reports each failure on its own', async () => {
    const w = await committedNotPurged();
    await inspect(w, async (db) => {
      const { remaining } = await remainingPlaintext(db, w.clock.now());
      for (const k of ['memories.search_text', 'life_entities.search_text', 'integration_records.content_hash', 'action_requests.payload_hash', 'action_approvals.payload_hash', 'memories.content', 'users.email']) expect(remaining[k], k).toBeGreaterThan(0);
    });
    // Purge, then break one thing at a time on a copy of the purged database.
    expect((await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)])).outcome).toBe('completed');
    const { verifyPurged } = await import('../src/crypto/commit');
    const cases: [string, (db: Database) => Promise<void>][] = [
      ['plaintext', (db) => tamper(db, 'user_preferences', "UPDATE user_preferences SET text = 'ZQXSYN back' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)")],
      ['encrypted_records', (db) => tamper(db, 'user_preferences', "UPDATE user_preferences SET text_ct = 'enc:v1:AAAA' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)")],
      ['keyed_hash_versions', (db) => tamper(db, 'memories', "UPDATE memories SET subject_mac = replace(subject_mac, 'hmac:v1:ik1:', 'hmac:v1:ik0:') WHERE subject_mac IS NOT NULL")],
      ['foreign_keys', (db) => tamper(db, 'user_preferences', "UPDATE user_preferences SET user_id = 'ghost' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)", [], { foreignKeysOff: true })],
      ['audit_chain', (db) => tamper(db, 'audit_logs', "UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 3")],
    ];
    const clean = join(w.dir, 'clean.db');
    copyFileSync(w.dbPath, clean);
    for (const [key, damage] of cases) {
      copyFileSync(clean, w.dbPath);
      for (const s of ['-wal', '-shm']) rmSync(`${w.dbPath}${s}`, { force: true });
      await inspect(w, async (db, journal) => {
        const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
        expect((await verifyPurged(db, journal, keys, w.auditKeys, w.clock.now())).ok, `${key} before`).toBe(true);
        await damage(db);
        const v = await verifyPurged(db, journal, keys, w.auditKeys, w.clock.now());
        expect(v.ok, key).toBe(false);
        expect(Object.keys(v.failures), key).toContain(key);
      });
    }
    // Owner isolation and commitment evidence.
    copyFileSync(clean, w.dbPath);
    await inspect(w, async (db, journal) => {
      const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
      await tamper(db, 'user_preferences', "UPDATE user_preferences SET user_id = 'someone-else' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)", [], { foreignKeysOff: true });
      expect(Object.keys((await verifyPurged(db, journal, keys, w.auditKeys, w.clock.now())).failures)).toContain('owner_isolation');
    });
    copyFileSync(clean, w.dbPath);
    await inspect(w, async (db) => {
      const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys });
      const empty = new (await import('../src/journal/deletion-journal')).DeletionJournal(SqliteDatabase.open(':memory:'), [J1]);
      migrateJournal(empty);
      const v = await verifyPurged(db, empty, keys, w.auditKeys, w.clock.now());
      expect(Object.keys(v.failures)).toEqual(expect.arrayContaining(['commitment_evidence', 'deletion_journal']));
    });
  });

  it('resuming refuses when the audit chain no longer verifies (gate), and purges nothing', async () => {
    const w = await committedNotPurged();
    const db = SqliteDatabase.open(w.dbPath);
    await tamper(db, 'audit_logs', "UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 3");
    const before = (await remainingPlaintext(db, w.clock.now())).remaining;
    await db.close();
    const r = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)]);
    expect(r.out).toContain('Refused: deletion_journal_audit_unverified');
    await inspect(w, async (db2) => expect((await remainingPlaintext(db2, w.clock.now())).remaining).toEqual(before));
  });
});

function migrateJournal(j: DeletionJournal) {
  migrateSqlite(j.db as SqliteDatabase, JOURNAL_MIGRATIONS_DIR);
}

describe('F10.12 Stage C part 4: each safeguard on its own (2)', () => {
  const stopAfterCommit = (p: string) => { if (p === 'commit_after_commit') throw new Error('stop here'); };
  const stopAfterMarker = (p: string) => { if (p === 'commit_after_marker') throw new Error('stop here'); };

  it('an approval carrying only its unkeyed hash keeps it (never left without any binding); verification then stops the command', async () => {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w), { hook: stopAfterCommit })).outcome).toBe('refused');
    const db = SqliteDatabase.open(w.dbPath);
    const approval = (await db.first<{ id: string; payload_hash: string }>('SELECT id, payload_hash FROM action_approvals WHERE action_id = ?', [w.a1.id]))!;
    await tamper(db, 'action_approvals', 'UPDATE action_approvals SET payload_mac = NULL WHERE id = ?', [approval.id]);
    const withMac = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM action_approvals WHERE payload_hash IS NOT NULL AND payload_mac IS NOT NULL'))!.n;
    const res = await purgePlaintext({ db, auditKeys: w.auditKeys, userId: w.ownerId, now: w.clock.now() }, await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys }));
    // Exactly the approvals that carry their keyed hash are purged, and counted.
    expect(res.purged['action_approvals.payload_hash'] ?? 0).toBe(withMac);
    expect((await db.first<{ payload_hash: string | null }>('SELECT payload_hash FROM action_approvals WHERE id = ?', [approval.id]))!.payload_hash).toBe(approval.payload_hash);
    await db.close();
    const r = await commitCommand(w, [PASSWORD, await encodeRecoveryKey(w.rk)]);
    expect(r.outcome).toBe('stopped');
    expect(r.out).toMatch(/FAILED (plaintext|encrypted_records)/);
    expect(r.out).toContain('Stopped: verification after the purge failed');
  });

  it('an exchange-request hash past its 7-day retention is cleared by the purge; one inside it is kept', async () => {
    const w = await world();
    await claimRequest(w.db, w.ownerId, 'req-old-0000002', await requestHash(undefined, 'ZQXSYN old'), w.clock.now(), 5 * MIN, requestInput(undefined, 'ZQXSYN old'));
    await w.stop();
    w.clock.advance(8 * DAY);
    expect((await commitCommand(w, await answersFor(w), { hook: stopAfterCommit })).outcome).toBe('refused');
    const db = SqliteDatabase.open(w.dbPath);
    const r = await purgePlaintext({ db, auditKeys: w.auditKeys, userId: w.ownerId, now: w.clock.now() }, await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: w.wrapKeys }));
    expect(r.purged['exchange_requests.request_hash']).toBe(1);
    expect(await db.first("SELECT request_hash, request_hash_cleared_at IS NOT NULL AS cleared, request_mac IS NOT NULL AS mac FROM exchange_requests WHERE client_request_id = 'req-old-0000002'")).toEqual({ request_hash: null, cleared: 1, mac: 1 });
    await db.close();
  });

  it('a value still present elsewhere in the file (a readable column outside the inventory) stops the command at the byte scan', async () => {
    const w = await world();
    const content = (await w.db.first<{ content: string }>('SELECT content FROM memories WHERE id = ?', [w.m2.id]))!.content;
    // (A readable, unconstrained column: the screening rule of an imported record.)
    await w.db.run('UPDATE integration_records SET screening_rule = ? WHERE rowid = (SELECT MIN(rowid) FROM integration_records)', [content]).catch(async () => {
      await tamper(w.db, 'integration_records', 'UPDATE integration_records SET screening_rule = ? WHERE rowid = (SELECT MIN(rowid) FROM integration_records)', [content]);
    });
    await w.stop();
    const r = await commitCommand(w, await answersFor(w));
    expect(r.outcome, r.out).toBe('stopped');
    expect(r.out).toContain('value(s) still found in the database files after VACUUM');
  });

  it('completing a pending commitment is refused when any other preflight check fails (a tampered copy)', async () => {
    const w = await world();
    await w.stop();
    expect((await commitCommand(w, await answersFor(w), { hook: stopAfterMarker })).outcome).toBe('refused');
    const db = SqliteDatabase.open(w.dbPath);
    await tamper(db, 'user_preferences', "UPDATE user_preferences SET text_ct = 'enc:v1:AAAA' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)");
    await db.close();
    const r = await commitCommand(w, await answersFor(w));
    expect(r.out).toMatch(/Refused: preflight_encrypted_records_verification_failed/);
    await inspect(w, async (db2, journal) => {
      expect(await commitRows(db2)).toBe(0);
      expect(await commitmentVerdict(db2, await journal.entries())).toMatchObject({ state: 'pending' });
    });
  });

  it('completing a pending commitment is refused when the only backup of that state has a journal older than one marker', async () => {
    const w = await world();
    await w.stop();
    // A backup Bx of this state; then a journal-only entry (the database is unchanged).
    const bx = await createBackup(w.env());
    const jdb = SqliteDatabase.open(w.jpath);
    const { DeletionJournal } = await import('../src/journal/deletion-journal');
    await new DeletionJournal(jdb, [J1]).append({ kind: 'preference', recordId: 'pref-synthetic', ownerId: w.ownerId, phase: 'intent', deletedAt: w.clock.now() });
    await jdb.close();
    // The command's own backup B, then a crash after the marker.
    const before = new Set(listBackups(w.env(), 'primary').map((b) => b.id));
    expect((await commitCommand(w, await answersFor(w), { hook: stopAfterMarker })).outcome).toBe('refused');
    const b = listBackups(w.env(), 'primary').find((x) => !before.has(x.id))!;
    // B moved aside (never deleted): only Bx holds this database state, and its journal is two entries behind.
    const { renameSync } = await import('node:fs');
    for (const d of [w.config.backup.dir, w.config.backup.journalDir]) renameSync(join(d, b.id), join(w.dir, `aside-${d === w.config.backup.dir ? 'db' : 'journal'}`));
    const r = await commitCommand(w, await answersFor(w));
    expect(r.out).toContain('Refused: journal_not_one_marker_ahead_of_backup');
    await inspect(w, async (db) => expect(await commitRows(db)).toBe(0));
    expect(bx.primary.id).not.toBe(b.id);
  });
});
