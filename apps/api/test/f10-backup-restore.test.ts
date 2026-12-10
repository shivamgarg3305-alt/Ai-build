// F10.11: encrypted backup and restore. Synthetic data only; Linux file operations in temporary directories; no
// network. Synthetic content carries ZQXSECRET so the no-content scans can prove nothing personal reaches manifests,
// inventories, key files, command output or audit entries.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAMILY_COOKIE } from '@assistant/shared';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain, withAuditChain } from '../src/auth/audit';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { BackupError, CHUNK, decryptFile, deriveBackupKeys, encryptFile } from '../src/crypto/backup-format';
import { createBackup, listBackups, readSet, setupBackupKeys, verifyBackup, type BackupEnv } from '../src/crypto/backup';
import { CONFIRM, runBackupCommand } from '../src/crypto/backup-command';
import { runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { encodeRecoveryKey, generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import { installRestore, recoverRestore, restoreBackup, stagingPathFor } from '../src/crypto/restore';
import { SqliteDatabase } from '../src/db/sqlite';
import type { DeletionJournal } from '../src/journal/deletion-journal';
import { acquireMaintenanceLock, type ProcessProbe } from '../src/journal/locks';
import { openNodeJournal } from '../src/journal/node-journal';
import { executeRecovery, prepareRecovery } from '../src/journal/recovery';
import { CSRF_HEADERS, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const MARK = 'ZQXSECRET';
const START = Date.parse('2026-12-04T09:00:00.000Z');
const MIN = 60_000;
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const J2 = { id: 'j2', secret: 'synthetic-journal-key-two-'.padEnd(48, '2') };
const b64 = () => toBase64Url(randomKeyBytes());

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('backup tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

/** A file-backed synthetic EVIE: journal, wrapping key, key hierarchy (known recovery key), backup keys and dirs. */
async function world(options: { encrypt?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evie-backup-'));
  temps.push(dir);
  const dbPath = join(dir, 'data', 'primary.db');
  const jpath = join(dir, 'journal', 'deletion-journal.db');
  const storage = join(dir, 'storage');
  mkdirSync(storage, { recursive: true });
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const wrap = `w1:${b64()}`;
  const backupKey = { id: 'b1', secret: b64() };
  const rk = generateRecoveryKey();
  let journal: DeletionJournal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }, clock.now()))!;
  let app = createTestApp({ dbPath, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
  const token = await registerOwner(app.app);
  let call = client(app.app, token);
  const ownerId = (await app.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const wrapKeys = await loadServerWrappingKeys(app.services.config.contentWrapKeys);
  await initialiseKeyHierarchy({ db: app.db, auditKeys: app.services.config.auditKeys, userId: ownerId, now: clock.now(), wrapKeys }, rk);
  const config = {
    ...app.services.config,
    databasePath: dbPath,
    storageDir: storage,
    deletionJournal: { keys: [J1], path: jpath },
    backup: { keys: [backupKey], dir: join(dir, 'backups', 'db'), journalDir: join(dir, 'backups', 'journal') },
  };
  const env = (over: { config?: Partial<typeof config>; hook?: (p: string) => void; platform?: NodeJS.Platform } = {}): BackupEnv => ({ config: { ...config, ...over.config }, now: clock.now, platform: over.platform ?? 'linux', ...(over.hook ? { hook: over.hook } : {}) });
  await setupBackupKeys(env(), rk);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json().catch(() => null)) as Record<string, any>) };
  };
  const memory = async (content: string) => ((await json('POST', '/memories', { category: 'fact', content: `${MARK} ${content}`, evidence: { kind: 'owner_stated', confidence: 'high' } })).body!['memory'].id as string);
  if (options.encrypt) {
    await memory('encrypted fact one');
    const keys = await loadKeyHierarchy({ db: app.db, userId: ownerId, wrapKeys });
    const bctx = { db: app.db, auditKeys: app.services.config.auditKeys, userId: ownerId, now: clock.now() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    expect((await verifyBackfill(bctx, keys)).ok).toBe(true);
  }
  /** Stops "the server": closes every connection to the primary database and the journal. */
  const stop = async () => {
    await app.db.close().catch(() => undefined);
    await (journal.db as SqliteDatabase).close().catch(() => undefined);
  };
  /** Starts a fresh app on the (restored) files. */
  const start = async () => {
    journal = (await openNodeJournal({ deletionJournal: { keys: config.deletionJournal.keys, path: jpath } }))!;
    app = createTestApp({ dbPath, migrate: false, env: { CONTENT_WRAP_KEYS: config.contentWrapKeys.map((k) => `${k.id}:${k.secret}`).join(',') }, overrides: { now: clock.now, deletionJournal: journal } });
    return app;
  };
  const login = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    if (res.status === 200) call = client(app.app, sessionTokenOf(res)!);
    return res.status;
  };
  return { dir, dbPath, jpath, clock, rk, wrap, backupKey, ownerId, token, config, env, json, memory, stop, start, login, get app() { return app; }, get journal() { return journal; } };
}
type World = Awaited<ReturnType<typeof world>>;
const status = async (db: SqliteDatabase, table: string, id: string) => (await db.first<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, [id]))?.status ?? null;
const refusedWith = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e, code).toBeInstanceOf(BackupError);
  expect((e as BackupError).code).toBe(code);
};
function allText(w: World): string {
  const parts: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(json|jsonl)$|COMPLETE$/.test(f.name)) parts.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(w.dir, 'backups'));
  return parts.join('\n');
}

describe('F10.11 backup: consistency, encryption, manifests', () => {
  it('a backup includes uncheckpointed WAL data, leaves the live database byte-identical, and verifies end to end', async () => {
    const w = await world();
    const m = await w.memory('written just before the backup');
    expect(existsSync(`${w.dbPath}-wal`)).toBe(true); // the write is (at least partly) only in the WAL
    const before = [readFileSync(w.dbPath), readFileSync(`${w.dbPath}-wal`)];
    const r = await createBackup(w.env());
    expect(readFileSync(w.dbPath).equals(before[0]!)).toBe(true);
    expect(readFileSync(`${w.dbPath}-wal`).equals(before[1]!)).toBe(true);
    const v = await verifyBackup(w.env(), 'primary', r.primary.id);
    expect(v).toMatchObject({ kind: 'primary', database: 'ok', chain: 'verified' });
    expect((await verifyBackup(w.env(), 'journal', r.journal.id)).chain).toBe('verified');
    // The snapshot holds the WAL-only row (decrypt into scratch and look).
    const scratch = join(w.dir, 'peek');
    mkdirSync(scratch);
    const { openSet } = await import('../src/crypto/backup');
    await openSet(w.env(), readSet(w.env(), 'primary', r.primary.id), join(scratch, 'p.db'));
    const p = SqliteDatabase.openReadOnly(join(scratch, 'p.db'));
    expect(await p.first('SELECT id FROM memories WHERE id = ?', [m])).toBeTruthy();
    await p.close();
    // Separate directories, owner-only permissions, COMPLETE, inventory; no plaintext database file left anywhere.
    expect(r.primary.dir.startsWith(join(w.dir, 'backups', 'db'))).toBe(true);
    expect(r.journal.dir.startsWith(join(w.dir, 'backups', 'journal'))).toBe(true);
    for (const d of [r.primary.dir, r.journal.dir]) {
      expect(statSync(d).mode & 0o777).toBe(0o700);
      for (const f of readdirSync(d)) expect(statSync(join(d, f)).mode & 0o777, f).toBe(0o600);
      expect(readdirSync(d).sort()).toEqual(['COMPLETE', 'manifest.json', d === r.primary.dir ? 'primary.db.enc' : 'deletion-journal.db.enc'].sort());
    }
    expect(readFileSync(join(r.primary.dir, 'primary.db.enc')).includes(Buffer.from(MARK))).toBe(false);
    expect(listBackups(w.env(), 'primary')).toEqual([{ id: r.primary.id, complete: true, createdAt: expect.any(String) }]);
    expect(allText(w)).not.toContain(MARK);
    const manifest = readSet(w.env(), 'primary', r.primary.id).manifest;
    expect(manifest).toMatchObject({ kind: 'primary', backupKey: { version: 'b1' }, encryption: { state: 'plaintext' }, ownerId: w.ownerId });
    expect(JSON.stringify(manifest)).not.toContain(w.backupKey.secret);
  });

  it('chunk authentication: tampering, reordering, truncation, trailing data and cross-file swaps are refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-chunks-'));
    temps.push(dir);
    const src = join(dir, 'plain');
    writeFileSync(src, (await import('node:crypto')).randomBytes(CHUNK * 2 + 1234));
    const keys = await deriveBackupKeys('b1', randomKeyBytes());
    await encryptFile(src, join(dir, 'enc'), keys, 'id-1', 'primary.db');
    const enc = readFileSync(join(dir, 'enc'));
    const ok = await decryptFile(join(dir, 'enc'), null, keys, 'id-1', 'primary.db');
    expect(ok.chunks).toBe(3);
    const rec = (buf: Buffer) => {
      const out: Buffer[] = [];
      for (let o = 0; o < buf.length; ) {
        const len = buf.readUInt32BE(o);
        out.push(buf.subarray(o, o + 16 + len));
        o += 16 + len;
      }
      return out;
    };
    const parts = rec(enc);
    const attempt = async (bytes: Buffer, id = 'id-1', file = 'primary.db', k = keys) => {
      writeFileSync(join(dir, 'try'), bytes);
      return decryptFile(join(dir, 'try'), null, k, id, file).then(() => 'accepted', (e: BackupError) => e.code);
    };
    const flipped = Buffer.from(enc);
    flipped[100] = flipped[100]! ^ 1;
    expect(await attempt(flipped)).toBe('backup_tampered');
    expect(await attempt(Buffer.concat([parts[1]!, parts[0]!, parts[2]!]))).toBe('backup_tampered');
    expect(await attempt(Buffer.concat([parts[0]!, parts[1]!]))).toBe('backup_truncated');
    expect(await attempt(Buffer.concat([enc, Buffer.from([0])]))).toBe('backup_trailing_data');
    expect(await attempt(enc, 'id-2')).toBe('backup_tampered'); // another backup's chunks
    expect(await attempt(enc, 'id-1', 'deletion-journal.db')).toBe('backup_tampered'); // another file's chunks
    expect(await attempt(enc, 'id-1', 'primary.db', await deriveBackupKeys('b1', randomKeyBytes()))).toBe('backup_tampered'); // wrong key
    expect(await attempt(Buffer.from([]))).toBe('backup_truncated');
  });

  it('a tampered manifest, a missing COMPLETE, a wrong or missing backup key are refused; the recovery key opens it', async () => {
    const w = await world();
    const r = await createBackup(w.env());
    const mpath = join(r.primary.dir, 'manifest.json');
    const original = readFileSync(mpath, 'utf8');
    writeFileSync(mpath, original.replace('"primary"', '"primary" '));
    await refusedWith(verifyBackup(w.env(), 'primary', r.primary.id), 'manifest_tampered'); // COMPLETE no longer matches
    const edited = JSON.stringify({ ...JSON.parse(original), createdAt: '2020-01-01T00:00:00.000Z' }, null, 2);
    writeFileSync(mpath, edited);
    const { sha256File } = await import('../src/crypto/backup-format');
    writeFileSync(join(r.primary.dir, 'COMPLETE'), sha256File(mpath));
    await refusedWith(verifyBackup(w.env(), 'primary', r.primary.id), 'manifest_tampered'); // the MAC catches it
    writeFileSync(mpath, original);
    writeFileSync(join(r.primary.dir, 'COMPLETE'), sha256File(mpath));
    expect((await verifyBackup(w.env(), 'primary', r.primary.id)).chain).toBe('verified');
    const wrongKey = { config: { backup: { ...w.config.backup, keys: [{ id: 'b1', secret: b64() }] } } };
    await refusedWith(verifyBackup(w.env(wrongKey), 'primary', r.primary.id), 'backup_key_missing');
    await refusedWith(verifyBackup(w.env({ config: { backup: { ...w.config.backup, keys: [] } } }), 'primary', r.primary.id), 'backup_key_missing');
    expect((await verifyBackup(w.env(wrongKey), 'primary', r.primary.id, w.rk)).chain).toBe('verified'); // BACKUP_KEYS lost: the recovery key
    await refusedWith(verifyBackup(w.env(wrongKey), 'primary', r.primary.id, generateRecoveryKey()), 'recovery_key_wrong');
    // A manifest whose recovery copy holds ANOTHER key (wrapped under the same recovery key): its check value refuses it.
    const { wrapBackupKeyWithRecoveryKey } = await import('../src/crypto/backup-format');
    const swapped = JSON.parse(original);
    swapped.backupKey.recoveryCopy = await wrapBackupKeyWithRecoveryKey(randomKeyBytes(), 'b1', w.rk);
    writeFileSync(mpath, JSON.stringify(swapped, null, 2));
    writeFileSync(join(r.primary.dir, 'COMPLETE'), sha256File(mpath));
    await refusedWith(verifyBackup(w.env(wrongKey), 'primary', r.primary.id, w.rk), 'backup_key_check_failed');
    writeFileSync(mpath, original);
    writeFileSync(join(r.primary.dir, 'COMPLETE'), sha256File(mpath));
    rmSync(join(r.primary.dir, 'COMPLETE'));
    await refusedWith(verifyBackup(w.env(), 'primary', r.primary.id), 'backup_incomplete');
    await refusedWith(restoreBackup(w.env(), { backupId: r.primary.id }), 'backup_incomplete');
  });

  it('backup keys: recovery copies need THE recovery key; a key without a copy, or storage files, refuse the backup', async () => {
    const w = await world();
    await refusedWith(setupBackupKeys(w.env({ config: { backup: { ...w.config.backup, keys: [{ id: 'b2', secret: b64() }, w.backupKey] } } }), generateRecoveryKey()), 'recovery_key_wrong');
    await refusedWith(createBackup(w.env({ config: { backup: { ...w.config.backup, keys: [{ id: 'b2', secret: b64() }, w.backupKey] } } })), 'backup_key_recovery_copy_missing');
    writeFileSync(join(w.config.storageDir, 'unclassified.bin'), 'x');
    await refusedWith(createBackup(w.env()), 'storage_dir_not_empty');
    rmSync(join(w.config.storageDir, 'unclassified.bin'));
    expect((await createBackup(w.env())).primary.id).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    // A failing live audit chain or journal refuses a backup (nothing written).
    await w.app.db.run('DROP TRIGGER audit_logs_no_update');
    await w.app.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    await refusedWith(createBackup(w.env()), 'audit_unverified');
  });

  it('crashes at every backup boundary leave the live database unchanged and never a restorable partial set', async () => {
    for (const point of ['primary_after_snapshot', 'primary_after_encrypt', 'primary_after_manifest', 'primary_after_rename', 'journal_after_snapshot', 'journal_after_rename', 'journal_after_complete']) {
      const w = await world();
      await w.memory('before the crash');
      const live = readFileSync(w.dbPath);
      await expect(createBackup(w.env({ hook: (p) => { if (p === point) throw new Error('crash'); } }))).rejects.toThrow('crash');
      expect(readFileSync(w.dbPath).equals(live), point).toBe(true);
      const sets = listBackups(w.env(), 'primary');
      for (const s of sets) if (!s.complete) await refusedWith(restoreBackup(w.env(), { backupId: s.id }), 'backup_incomplete');
      // A plaintext snapshot never survives outside staging, and the next run clears staging and completes.
      const next = await createBackup(w.env());
      expect(next.primary.id).toBeTruthy();
      for (const d of [w.config.backup.dir, w.config.backup.journalDir]) expect(readdirSync(d).filter((f) => f.startsWith('.staging-')), point).toEqual([]);
    }
  }, 60_000); // one backup per crash point: near the 5s default alone, over it under a parallel full run
});

describe('F10.11 restore', () => {
  it('a recent backup: restored, later writes gone, everything invalidated, sign in again with the backup-time password', async () => {
    const w = await world();
    const kept = await w.memory('kept by the backup');
    // Post-backup-sensitive state: a trusted device, a recovery-code batch, a pending action.
    expect((await w.json('POST', '/auth/recovery-codes', { password: PASSWORD })).status).toBeLessThan(300);
    await w.app.db.run("INSERT INTO trusted_devices (id, user_id, token_hash, key_version, label, created_at, last_used_at, expires_at) VALUES ('dev-1', ?, ?, 'd1', 'synthetic device', '2026-12-04T09:00:00.000Z', '2026-12-04T09:00:00.000Z', '2027-12-04T09:00:00.000Z')", [w.ownerId, 'a'.repeat(64)]);
    for (const cap of ['prepare']) await w.json('PUT', '/permissions', { capability: cap, resource: 'preferences', state: 'enabled' });
    expect((await w.json('POST', '/actions', { type: 'preference.add', payload: { text: `${MARK} pending` } })).status).toBe(201);
    const b = await createBackup(w.env());
    w.clock.advance(MIN);
    const later = await w.memory('written after the backup');
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r).toMatchObject({ mode: 'normal', journalSource: 'live', gate: null });
    expect(r.invalidated.sessions).toBeGreaterThan(0);
    expect(r.invalidated.recoveryBatches).toBe(1);
    expect(r.invalidated.devices).toBe(1);
    expect(r.invalidated.actionsCancelled).toBe(1);
    const app = await w.start();
    expect(await status(app.db, 'memories', kept)).toBe('active');
    expect(await status(app.db, 'memories', later)).toBeNull();
    expect(await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 0 });
    expect(await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM trusted_devices WHERE revoked_at IS NULL')).toEqual({ n: 0 });
    expect(await app.db.first('SELECT revoked_reason FROM trusted_devices WHERE id = ?', ['dev-1'])).toEqual({ revoked_reason: 'recovery' });
    expect(await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_batches WHERE superseded_at IS NULL')).toEqual({ n: 0 });
    expect((await app.db.first<{ status: string; error_code: string }>('SELECT status, error_code FROM action_requests'))).toEqual({ status: 'cancelled', error_code: 'cancelled_by_restore' });
    // The old session no longer works; the backup-time password does.
    expect((await client(app.app, w.token)('GET', '/memories')).status).toBe(401);
    expect(await w.login()).toBe(200);
    expect((await w.json('GET', '/memories')).status).toBe(200);
    // Recorded and verifiable; the replaced database is kept (aside, and as hashed evidence).
    const restored = await app.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'database.restored'");
    expect(JSON.parse(restored!.metadata)).toMatchObject({ backupId: b.primary.id, mode: 'normal' });
    expect((await verifyAuditChain(app.db, app.services.config.auditKeys)).status).toBe('verified');
    expect(readdirSync(join(w.dir, 'data')).some((f) => f.includes('.pre-restore-'))).toBe(true);
    expect(readdirSync(join(w.config.backup.dir, 'restore-evidence', r.restoreId))).toContain('original.db');
    expect(allText(w) + restored!.metadata).not.toContain(MARK);
  });

  it('family legacy: a restore never brings back family access, even for a member revoked after the backup', async () => {
    const w = await world();
    const family = (path: string, body: unknown, cookie?: string) =>
      w.app.app.request(`/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    const created = (await w.json('POST', '/family-members', { label: 'Synthetic restored relative', grants: { memories: true, life: true } })).body!;
    const handle = created['member'].handle as string;
    const setup = await family('/family/auth/setup', { handle, setupCode: created['setupCode'], password: 'synthetic family password 1' });
    expect(setup.status).toBe(200);
    const familyCookie = setup.headers.getSetCookie().find((c) => c.startsWith(`${FAMILY_COOKIE}=`))!.split(';')[0]!;
    // A second member still awaiting setup at backup time.
    const pending = (await w.json('POST', '/family-members', { label: 'Synthetic pending relative', grants: { memories: true, life: false } })).body!;
    const b = await createBackup(w.env());
    w.clock.advance(MIN);
    // After the backup, the owner revokes the first member.
    expect((await w.json('POST', `/family-members/${created['member'].id}/revoke`)).status).toBe(200);
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r.invalidated).toMatchObject({ familySessions: 1, familyAccessReset: 2 });
    const app = await w.start();
    // The backup still says "active", but nothing can sign in: no session, no password, no setup code.
    expect(await app.db.all('SELECT id FROM family_sessions')).toEqual([]);
    expect(await app.db.all("SELECT id FROM family_members WHERE password_hash IS NOT NULL OR setup_code_hash IS NOT NULL")).toEqual([]);
    expect((await app.app.request('/api/v1/family/me', { headers: { cookie: familyCookie } })).status).toBe(401);
    expect((await family('/family/auth/login', { handle, password: 'synthetic family password 1' })).status).toBe(401);
    expect((await family('/family/auth/setup', { handle: pending['member'].handle, setupCode: pending['setupCode'], password: 'synthetic family password 2' })).status).toBe(401);
    // The owner decides again (and sees why).
    expect(await w.login()).toBe(200);
    const members = (await w.json('GET', '/family-members')).body!['members'];
    expect(members.map((m: { state: string }) => m.state)).toEqual(['awaiting_setup', 'awaiting_setup']);
  });

  it('a backup older than recorded deletions: every later deletion is replayed (no resurrection)', async () => {
    const w = await world();
    const m = await w.memory('deleted after the backup');
    const b = await createBackup(w.env());
    w.clock.advance(MIN);
    expect((await w.json('DELETE', `/memories/${m}`)).status).toBe(204);
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r.replay.applied).toBe(1);
    const app = await w.start();
    expect(await status(app.db, 'memories', m)).toBe('deleted');
  });

  it('rebuilt deletions after the backup: proven by the preserved live database; refused when it is lost (D3)', async () => {
    for (const liveLost of [false, true]) {
      const w = await world();
      const m = await w.memory('erased before the journal existed');
      const b = await createBackup(w.env());
      w.clock.advance(MIN);
      // A deletion the live journal never saw, then an initialisation that records it as a rebuilt entry.
      await w.app.db.run('DROP TRIGGER IF EXISTS memories_dual_write_update');
      const { deleteMemory } = await import('../src/memory/vault');
      const { replayHandle } = await import('../src/journal/deletion-journal');
      await deleteMemory({ db: replayHandle(w.app.services.db), auditKeys: w.app.services.config.auditKeys, userId: w.ownerId, now: w.clock.now() }, m);
      await w.stop();
      const renv = { primary: SqliteDatabase.open(w.dbPath), config: { deletionJournal: { keys: [J2, J1], path: w.jpath }, auditKeys: w.config.auditKeys }, now: w.clock.now, platform: 'linux' as const };
      const plan = await prepareRecovery(renv, 'initialise');
      expect((await executeRecovery(renv, plan, [])).gate).toBeNull();
      await renv.primary.close();
      const env2 = w.env({ config: { deletionJournal: { keys: [J2, J1], path: w.jpath } } });
      if (liveLost) {
        rmSync(w.dbPath);
        for (const s of ['-wal', '-shm']) rmSync(`${w.dbPath}${s}`, { force: true });
        await refusedWith(restoreBackup(env2, { backupId: b.primary.id }), 'deletion_evidence_unprovable');
        expect(existsSync(w.dbPath)).toBe(false); // nothing installed
      } else {
        const r = await restoreBackup(env2, { backupId: b.primary.id });
        expect(r.replay.applied).toBe(1);
        const db = SqliteDatabase.openReadOnly(w.dbPath);
        expect(await status(db, 'memories', m)).toBe('deleted');
        await db.close();
      }
    }
  });

  it('audit-chain failure: refused without approval; with approval the failing database is kept and the recovery recorded', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.app.db.run('DROP TRIGGER audit_logs_no_update');
    await w.app.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    await w.stop();
    const live = readFileSync(w.dbPath);
    await refusedWith(restoreBackup(w.env(), { backupId: b.primary.id }), 'audit_failure_requires_approval');
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
    const r = await restoreBackup(w.env(), { backupId: b.primary.id, auditFailureApproved: true });
    expect(r.mode).toBe('audit_failure_recovery');
    expect(readFileSync(join(w.config.backup.dir, 'restore-evidence', r.restoreId, 'original.db')).equals(live)).toBe(true);
    const db = SqliteDatabase.openReadOnly(w.dbPath);
    expect(JSON.parse((await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'database.restored'"))!.metadata).mode).toBe('audit_failure_recovery');
    await db.close();
  });

  it('a lost server wrapping key: refused, then recovered with the offline recovery key; encrypted reads work again', async () => {
    const w = await world({ encrypt: true });
    const b = await createBackup(w.env());
    await w.stop();
    const newWrap = [{ id: 'w2', secret: b64() }];
    await refusedWith(restoreBackup(w.env({ config: { contentWrapKeys: newWrap } }), { backupId: b.primary.id }), 'content_keys_unavailable');
    await refusedWith(restoreBackup(w.env({ config: { contentWrapKeys: newWrap } }), { backupId: b.primary.id, recoveryKey: generateRecoveryKey() }), 'recovery_key_wrong');
    const r = await restoreBackup(w.env({ config: { contentWrapKeys: newWrap } }), { backupId: b.primary.id, recoveryKey: w.rk });
    expect(r).toMatchObject({ keysRecoveredWithRecoveryKey: true, encryption: 'verified', gate: null });
    w.config.contentWrapKeys = newWrap;
    const app = await w.start();
    expect(await w.login()).toBe(200); // the keyed email lookup and decrypted reads under the NEW wrapping key
    expect(JSON.stringify((await w.json('GET', '/memories')).body)).toContain('encrypted fact one');
    expect(app).toBeTruthy();
  });

  it('F10.12: keyed approval bindings, approval tokens and request hashes survive backup and restore and still verify', async () => {
    const w = await world({ encrypt: true });
    for (const cap of ['prepare', 'execute']) await w.json('PUT', '/permissions', { capability: cap, resource: 'preferences', state: 'enabled' });
    const ids: string[] = [];
    for (const text of ['awaiting', 'approved']) {
      const a = (await w.json('POST', '/actions', { type: 'preference.add', payload: { text: `${MARK} ${text}` } })).body!['action'];
      const submitted = (await w.json('POST', `/actions/${a.id}/submit`)).body!['action'];
      if (text === 'approved') expect((await w.json('POST', `/actions/${a.id}/approve`, { approvalToken: submitted.approvalToken })).status).toBe(200);
      ids.push(a.id);
    }
    const before = await w.app.db.all('SELECT id, payload_mac, approval_token FROM action_requests ORDER BY id');
    const approvalsBefore = await w.app.db.all('SELECT id, payload_mac FROM action_approvals ORDER BY id');
    expect(approvalsBefore).toEqual([{ id: expect.any(String), payload_mac: expect.stringMatching(/^hmac:v1:/) }]);
    const b = await createBackup(w.env());
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    // The restore's own verification (every copy and keyed hash, approvals included) passed: still 'verified'.
    expect(r).toMatchObject({ mode: 'normal', encryption: 'verified', gate: null, migrationsApplied: 0 });
    const app = await w.start();
    expect(await app.db.all('SELECT id, payload_mac, approval_token FROM action_requests ORDER BY id')).toEqual(before);
    expect(await app.db.all('SELECT id, payload_mac FROM action_approvals ORDER BY id')).toEqual(approvalsBefore);
    // Section 14 / D5: non-final actions are cancelled by the restore; their tokens can never approve.
    expect(await app.db.all('SELECT status FROM action_requests ORDER BY id')).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }]);
    expect(await w.login()).toBe(200);
    const awaitingToken = (before as { id: string; approval_token: string | null }[]).find((x) => x.id === ids[0])!.approval_token;
    expect((await w.json('POST', `/actions/${ids[0]}/approve`, { approvalToken: awaitingToken })).status).toBe(409);
    const keys = await loadKeyHierarchy({ db: app.db, userId: w.ownerId, wrapKeys: await loadServerWrappingKeys(w.config.contentWrapKeys) });
    expect((await verifyBackfill({ db: app.db, auditKeys: app.services.config.auditKeys, userId: w.ownerId, now: w.clock.now() }, keys, { promote: false })).ok).toBe(true);
    expect((await verifyAuditChain(app.db, app.services.config.auditKeys)).status).toBe('verified');
  });

  it('F10.12: a verified backup from before payload_mac existed is caught up during restore, then verifies', async () => {
    const w = await world({ encrypt: true });
    for (const cap of ['prepare', 'execute']) await w.json('PUT', '/permissions', { capability: cap, resource: 'preferences', state: 'enabled' });
    const a = (await w.json('POST', '/actions', { type: 'preference.add', payload: { text: `${MARK} old` } })).body!['action'];
    const mac = (await w.app.db.first<{ payload_mac: string }>('SELECT payload_mac FROM action_requests WHERE id = ?', [a.id]))!.payload_mac;
    await w.app.db.run('UPDATE action_requests SET payload_mac = NULL'); // as written before migration 0023
    const b = await createBackup(w.env());
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r).toMatchObject({ mode: 'normal', encryption: 'verified', gate: null });
    const app = await w.start();
    expect(await app.db.first('SELECT payload_mac FROM action_requests WHERE id = ?', [a.id])).toEqual({ payload_mac: mac });
    const restored = await app.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'database.restored'");
    expect(JSON.parse(restored!.metadata)).toMatchObject({ keyedHashesCaughtUp: 1 });
    expect((await verifyAuditChain(app.db, app.services.config.auditKeys)).status).toBe('verified');
  });

  it('R4 drill: the whole host is lost; a NEW host is restored from the backup sets alone with the offline recovery key', async () => {
    const w = await world({ encrypt: true });
    const kept = await w.memory('kept through the host loss');
    const b = await createBackup(w.env());
    await w.stop();
    // The new host: an empty machine. Only the two backup sets are copied over; the database, the journal, the server
    // wrapping key and the backup key are all gone. What remains is the offline recovery key and the audit and journal
    // key configuration (secrets kept off-host, RUNBOOKS.md runbook 9).
    const root = mkdtempSync(join(tmpdir(), 'evie-new-host-'));
    temps.push(root);
    const nb = { dir: join(root, 'backups', 'db'), journalDir: join(root, 'backups', 'journal') };
    for (const [from, to] of [[w.config.backup.dir!, nb.dir], [w.config.backup.journalDir!, nb.journalDir]] as const) cpSync(from, to, { recursive: true });
    const ndb = join(root, 'data', 'primary.db');
    const njp = join(root, 'journal', 'deletion-journal.db');
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'journal'), { recursive: true });
    const newWrap = [{ id: 'w2', secret: b64() }];
    const fresh = { config: { databasePath: ndb, storageDir: join(root, 'storage'), contentWrapKeys: newWrap, deletionJournal: { keys: [J1], path: njp }, backup: { keys: [], dir: nb.dir, journalDir: nb.journalDir } } };
    mkdirSync(join(root, 'storage'), { recursive: true });
    await refusedWith(restoreBackup(w.env(fresh), { backupId: b.primary.id }), 'backup_key_missing');
    const r = await restoreBackup(w.env(fresh), { backupId: b.primary.id, journalBackupId: b.journal.id, recoveryKey: w.rk });
    expect(r).toMatchObject({ mode: 'live_database_missing', journalSource: 'backup', keysRecoveredWithRecoveryKey: true, encryption: 'verified', gate: null });
    expect(existsSync(ndb) && existsSync(njp)).toBe(true);
    // The new host runs: sign in with the backup-time password; encrypted records read under the NEW wrapping key.
    const journal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: njp } }))!;
    const app = createTestApp({ dbPath: ndb, migrate: false, env: { CONTENT_WRAP_KEYS: newWrap.map((k) => `${k.id}:${k.secret}`).join(',') }, overrides: { now: w.clock.now, deletionJournal: journal } });
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(res.status).toBe(200);
    const memories = await (await client(app.app, sessionTokenOf(res)!)('GET', '/memories')).json() as { memories: { id: string; content: string }[] };
    expect(memories.memories.map((m) => m.id)).toContain(kept);
    expect(JSON.stringify(memories)).toContain('kept through the host loss');
    expect((await verifyAuditChain(app.db, app.services.config.auditKeys)).status).toBe('verified');
    await app.db.close();
    await (journal.db as SqliteDatabase).close();
  });

  it('a lost backup key: refused; the recovery key opens the backup and the restore completes', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.stop();
    const lost = { config: { backup: { ...w.config.backup, keys: [] } } };
    await refusedWith(restoreBackup(w.env(lost), { backupId: b.primary.id }), 'backup_key_missing');
    expect((await restoreBackup(w.env(lost), { backupId: b.primary.id, recoveryKey: w.rk })).gate).toBeNull();
  });

  it('missing audit or journal key versions refuse the restore', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.stop();
    await refusedWith(restoreBackup(w.env({ config: { auditKeys: [{ id: 'a9', secret: 'another-audit-key-'.padEnd(48, '9') }] } }), { backupId: b.primary.id }), 'backup_audit_unverified');
    await refusedWith(restoreBackup(w.env({ config: { deletionJournal: { keys: [J2], path: w.jpath } } }), { backupId: b.primary.id }), 'live_journal_unverified');
  });

  it('a lost journal: restored from its own backup (installed); an older journal backup needs the gap accepted', async () => {
    const w = await world();
    const first = await createBackup(w.env());
    w.clock.advance(MIN);
    await w.memory('between the two backups');
    const second = await createBackup(w.env());
    await w.stop();
    rmSync(w.jpath);
    for (const s of ['-wal', '-shm']) rmSync(`${w.jpath}${s}`, { force: true });
    await refusedWith(restoreBackup(w.env(), { backupId: second.primary.id }), 'live_journal_missing');
    await refusedWith(restoreBackup(w.env(), { backupId: second.primary.id, journalBackupId: first.journal.id }), 'journal_backup_older_than_database_backup');
    const r = await restoreBackup(w.env(), { backupId: second.primary.id, journalBackupId: second.journal.id });
    expect(r).toMatchObject({ journalSource: 'backup', gate: null });
    expect(existsSync(w.jpath)).toBe(true);
  });

  it('a failing live journal is never replaced by a restore, even with a journal backup', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    const m = await w.memory('to give the journal an entry');
    expect((await w.json('DELETE', `/memories/${m}`)).status).toBe(204);
    await w.journal.db.run('DROP TRIGGER deletion_journal_no_update');
    await w.journal.db.run("UPDATE deletion_journal SET record_id = 'tampered' WHERE seq = 1");
    await w.stop();
    await refusedWith(restoreBackup(w.env(), { backupId: b.primary.id, journalBackupId: b.journal.id }), 'live_journal_unverified');
  });

  it('recovery refuses when the live database is neither the preserved original nor absent', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.stop();
    await expect(restoreBackup(w.env({ hook: (p) => { if (p === 'before_install') throw new Error('crash'); } }), { backupId: b.primary.id })).rejects.toThrow('crash');
    writeFileSync(w.dbPath, 'something else');
    await refusedWith(recoverRestore(w.env()), 'unexpected_files');
    expect(readFileSync(w.dbPath, 'utf8')).toBe('something else');
  });

  it('configuration: backup directories must be dedicated (never the database or journal directory, nor each other)', async () => {
    const { loadConfig } = await import('../src/env');
    const base = { NODE_ENV: 'test', SESSION_SECRET: 'x'.repeat(48), DATABASE_PATH: './data/a.db', DELETION_JOURNAL_PATH: './journal/j.db' };
    for (const [k, v] of [['BACKUP_DIR', './data'], ['BACKUP_DIR', './data/backups'], ['BACKUP_DIR', '.'], ['JOURNAL_BACKUP_DIR', './journal/b']] as const) {
      expect(() => loadConfig({ ...base, [k]: v }), `${k}=${v}`).toThrow(/dedicated directory/);
    }
    expect(() => loadConfig({ ...base, BACKUP_DIR: './backups', JOURNAL_BACKUP_DIR: './backups/journal' })).toThrow(/separate from BACKUP_DIR/);
    expect(loadConfig({ ...base, BACKUP_DIR: './backups/db', JOURNAL_BACKUP_DIR: './backups/journal', BACKUP_KEYS: `b1:${b64()}` }).backup).toMatchObject({ dir: './backups/db', journalDir: './backups/journal' });
    expect(() => loadConfig({ ...base, BACKUP_KEYS: 'b1:short' })).toThrow(/BACKUP_KEYS/);
  });

  it('an unknown schema (a migration this code does not have) is refused', async () => {
    const w = await world();
    await w.app.db.run("INSERT INTO _migrations (name, applied_at) VALUES ('9999_from_the_future.sql', '2026-12-04T00:00:00.000Z')");
    const b = await createBackup(w.env());
    await w.stop();
    await refusedWith(restoreBackup(w.env(), { backupId: b.primary.id }), 'backup_schema_unknown');
  });

  it('a damaged encrypted copy in the backup fails the encrypted-record sweep', async () => {
    const w = await world({ encrypt: true });
    await w.app.db.run('DROP TRIGGER memories_dual_write_update');
    const row = (await w.app.db.first<{ id: string; content_ct: string }>('SELECT id, content_ct FROM memories WHERE content_ct IS NOT NULL LIMIT 1'))!;
    await w.app.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [row.content_ct.slice(0, -4) + 'AAAA', row.id]);
    const b = await createBackup(w.env());
    await w.stop();
    const live = readFileSync(w.dbPath);
    await refusedWith(restoreBackup(w.env(), { backupId: b.primary.id }), 'encrypted_records_unverified');
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
  });

  it('a crash before installation leaves the live database untouched; after preparation, recovery completes the install', async () => {
    for (const point of ['after_decrypt', 'after_keys', 'after_preserve', 'after_journal', 'after_replay', 'after_invalidate']) {
      const w = await world();
      const b = await createBackup(w.env());
      await w.stop();
      const live = readFileSync(w.dbPath);
      await expect(restoreBackup(w.env({ hook: (p) => { if (p === point) throw new Error('crash'); } }), { backupId: b.primary.id })).rejects.toThrow('crash');
      expect(readFileSync(w.dbPath).equals(live), point).toBe(true);
      expect(readdirSync(join(w.dir, 'data')).filter((f) => f.includes('.restore-')), point).toEqual([]);
    }
    for (const point of ['before_install', 'install_move_db', 'install_rename', 'after_install']) {
      const w = await world();
      const later = (await createBackup(w.env())).primary.id;
      const m = await w.memory('after the backup');
      await w.app.db.run("SELECT 1"); // keep the WAL in place
      await w.stop();
      // Simulate an interrupted process: the hook throws, and the in-process cleanup is NOT what happens on a crash for
      // these points (they are past preparation).
      await expect(restoreBackup(w.env({ hook: (p) => { if (p === point) throw new Error('crash'); } }), { backupId: later })).rejects.toThrow('crash');
      const r = await recoverRestore(w.env());
      expect(r.gate, point).toBeNull();
      const db = SqliteDatabase.openReadOnly(w.dbPath);
      expect(await status(db, 'memories', m), point).toBeNull(); // the restored database is the one in place
      expect(await db.first("SELECT id FROM audit_logs WHERE event = 'database.restored'"), point).toBeTruthy();
      await db.close();
    }
  }, 60_000); // six full restore worlds: near the 5s default alone, over it under a parallel full run

  it('the WAL boundary: a crashed server left a WAL; a crash while moving it aside is completed by recovery', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.memory('only in the WAL of the crashed server');
    // Freeze the live set as a crashed server leaves it (database + uncheckpointed WAL + SHM), then stop.
    const frozen = ['', '-wal', '-shm'].filter((s) => existsSync(`${w.dbPath}${s}`)).map((s) => [s, readFileSync(`${w.dbPath}${s}`)] as const);
    expect(frozen.map(([s]) => s)).toContain('-wal');
    await w.stop();
    for (const [s, bytes] of frozen) writeFileSync(`${w.dbPath}${s}`, bytes);
    await expect(restoreBackup(w.env({ hook: (p) => { if (p === 'install_move-wal') throw new Error('crash'); } }), { backupId: b.primary.id })).rejects.toThrow('crash');
    const evidence = readdirSync(join(w.config.backup.dir, 'restore-evidence'))[0]!;
    expect(readFileSync(join(w.config.backup.dir, 'restore-evidence', evidence, 'original.db-wal')).equals(frozen.find(([s]) => s === '-wal')![1])).toBe(true);
    expect((await recoverRestore(w.env())).gate).toBeNull();
    expect(readdirSync(join(w.dir, 'data')).filter((f) => f.includes('.pre-restore-')).sort()).toEqual(expect.arrayContaining([expect.stringContaining('primary.db-wal.pre-restore-'), expect.stringContaining('primary.db.pre-restore-')]));
  });

  it('owner isolation and foreign keys are checked before installation', async () => {
    const iso = await world();
    await iso.app.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'O', 'x')");
    await iso.app.db.run("INSERT INTO ai_usage (id, user_id, request_id, provider, model, status, day, created_at) VALUES ('u1', 'other', 'r', 'p', 'm', 'completed', '2026-12-04', '2026-12-04T00:00:00.000Z')");
    const b1 = await createBackup(iso.env());
    await iso.stop();
    const live1 = readFileSync(iso.dbPath);
    await refusedWith(restoreBackup(iso.env(), { backupId: b1.primary.id }), 'owner_isolation_failed');
    expect(readFileSync(iso.dbPath).equals(live1)).toBe(true);
    const fk = await world();
    fk.app.db.raw.exec('PRAGMA foreign_keys = OFF; DROP TRIGGER tasks_same_owner_insert;'); // a damaged database
    await fk.app.db.run("INSERT INTO tasks (id, user_id, project_id, title) VALUES ('t1', ?, 'no-such-project', 'x')", [fk.ownerId]);
    const b2 = await createBackup(fk.env());
    await fk.stop();
    await refusedWith(restoreBackup(fk.env(), { backupId: b2.primary.id }), 'foreign_key_check_failed');
  });

  it('an unprepared staging file (a crash during preparation) is abandoned and kept; the live database stays', async () => {
    const w = await world();
    const b = await createBackup(w.env());
    await w.stop();
    const live = readFileSync(w.dbPath);
    copyFileSync(w.dbPath, stagingPathFor(w.dbPath, 'crashed-0000'));
    const r = await recoverRestore(w.env());
    expect(r.actions).toEqual(['abandoned_unprepared_staging']);
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
    expect(readdirSync(join(w.dir, 'data')).some((f) => f.endsWith('.pre-restore-abandoned'))).toBe(true);
    expect(b.primary.id).toBeTruthy();
    expect(() => installRestore(w.env(), 'nothing-here')).toThrow(/staging_missing/);
  });
});

describe('F10.11 the interactive command', () => {
  const probe = (): ProcessProbe => ({ platform: 'linux', host: () => 'h', bootId: () => 'b', startTicks: (p) => (p === 4242 ? '1' : 'absent'), selfPid: () => 4242, exists: (p) => p === 4242 });
  const run = (w: World, args: string[], answers: string[], over: { platform?: NodeJS.Platform; interactive?: boolean } = {}) => {
    let screen = '';
    return runBackupCommand(args, {
      env: w.env(over.platform ? { platform: over.platform } : {}),
      io: { write: (s) => void (screen += s), prompt: async (q) => ((screen += q), answers.shift() ?? '') },
      interactive: over.interactive ?? true,
      checkOwnerPassword: async (p) => p === PASSWORD,
      lock: () => acquireMaintenanceLock(w.jpath, w.dbPath, probe()),
    }).then((outcome) => ({ outcome, screen }));
  };

  it('password, confirmation, platform, interactivity; list/verify/create/restore through the command; no content', async () => {
    const w = await world();
    expect((await run(w, ['create'], [PASSWORD], { platform: 'darwin' })).screen).toBe('Refused: unsupported_platform\n');
    expect((await run(w, ['create'], [PASSWORD], { interactive: false })).screen).toBe('Refused: not_interactive\n');
    expect((await run(w, ['create'], ['wrong'])).screen).toContain('authentication_failed');
    expect((await run(w, ['create'], [PASSWORD, 'create backup'])).outcome).toBe('cancelled');
    expect(listBackups(w.env(), 'primary')).toEqual([]);
    const created = await run(w, ['create'], [PASSWORD, CONFIRM.create]);
    expect(created.outcome).toBe('completed');
    const id = listBackups(w.env(), 'primary')[0]!.id;
    expect((await run(w, ['list'], [])).screen).toContain(`${id}`);
    expect((await run(w, ['verify', id], [PASSWORD])).screen).toContain('authenticated; database ok; chain verified');
    const rkText = await encodeRecoveryKey(w.rk);
    expect((await run(w, ['key-setup'], [PASSWORD, rkText, CONFIRM.keySetup])).screen).toContain('none needed');
    await w.stop();
    const restored = await run(w, ['restore', id], [PASSWORD, CONFIRM.restore]);
    expect(restored.outcome, restored.screen).toBe('completed');
    expect(restored.screen).toMatch(/Invalidated: \d+ session/);
    expect(restored.screen + allText(w)).not.toContain(MARK);
    expect(restored.screen).not.toContain(rkText);
  });
});

// keep helpers referenced
void appendFileSync;
void withAuditChain;
