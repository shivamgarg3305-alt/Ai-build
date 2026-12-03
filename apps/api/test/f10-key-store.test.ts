// F10.2: persistent key hierarchy (migration 0018, src/crypto/key-store.ts). Synthetic keys generated per test only;
// no application record is encrypted and no real key is configured.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { CryptoError, decryptField, encryptField, randomKeyBytes, toBase64Url, type FieldContext } from '../src/crypto/content-crypto';
import { generateRecoveryKey, importServerWrappingKey, type Wrapper } from '../src/crypto/key-wrapping';
import {
  addKeyVersion,
  initialiseKeyHierarchy,
  keyHierarchyStatus,
  loadKeyHierarchy,
  recoverWithRecoveryKey,
  retireServerWrappingKey,
  rotateServerWrappingKey,
  type KeyStoreContext,
} from '../src/crypto/key-store';
import type { Database } from '../src/db/types';
import { client, createTestApp, registerOwner } from './helpers';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function wrapper(id: string): Promise<{ wk: Wrapper; secret: string }> {
  const secret = toBase64Url(randomKeyBytes());
  return { wk: await importServerWrappingKey(id, secret), secret };
}

async function setup(dbPath?: string) {
  const app = createTestApp(dbPath ? { dbPath } : {});
  const token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const w1 = await wrapper('w1');
  const rk = generateRecoveryKey();
  const ctx = (wrapKeys: Wrapper[], db: Database = app.db): KeyStoreContext => ({ db, auditKeys: app.services.config.auditKeys, userId, now: NOW, wrapKeys });
  const count = async (table: string) => (await app.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n;
  return { ...app, token, userId, w1, rk, ctx, count };
}
type S = Awaited<ReturnType<typeof setup>>;

const field = (ownerId: string): FieldContext => ({ table: 'memories', column: 'content', rowId: 'synthetic-row-1', ownerId, recordVersion: 1 });
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(CryptoError);
    expect((error as Error).message).toBe(`encryption error: ${(error as CryptoError).code}`);
    return (error as CryptoError).code;
  }
  throw new Error('expected a CryptoError');
};
const snapshot = async (s: S) => ({
  hierarchy: await s.db.all('SELECT * FROM content_key_hierarchy'),
  versions: await s.db.all('SELECT * FROM content_key_versions ORDER BY id'),
  copies: await s.db.all('SELECT * FROM content_key_server_copies ORDER BY key_id, wrapper_id'),
});
/** A database whose batches fail after their statements ran: the batch must roll back as a whole. */
const interrupted = (db: Database): Database => ({
  ...db,
  driver: db.driver,
  all: db.all.bind(db),
  first: db.first.bind(db),
  run: db.run.bind(db),
  ping: db.ping.bind(db),
  batch: (statements) => db.batch([...statements, { sql: 'INSERT INTO simulated_crash_table VALUES (1)' }]),
});

describe('F10.2 initialisation', () => {
  it('creates dk1, ik1 and lk1, each with a server copy, an independent recovery copy and a key-check value, in one audited step', async () => {
    const s = await setup();
    const keys = await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    expect([keys.dataKeys.current, keys.indexKeys.current, keys.lookupKeys.current]).toEqual(['dk1', 'ik1', 'lk1']);
    expect([await s.count('content_key_hierarchy'), await s.count('content_key_versions'), await s.count('content_key_server_copies')]).toEqual([1, 3, 3]);
    const versions = await s.db.all<{ recovery_copy: string; kcv: string }>('SELECT recovery_copy, kcv FROM content_key_versions');
    for (const v of versions) {
      expect(v.recovery_copy).toMatch(/^wrap:v1:rk:/);
      expect(v.kcv).toMatch(/^[0-9a-f]{32}$/);
    }
    const stored = await encryptField(keys.dataKeys, field(s.userId), 'synthetic secret note');
    expect(await decryptField((await loadKeyHierarchy(s.ctx([s.w1.wk]))).dataKeys, field(s.userId), stored)).toBe('synthetic secret note');
    expect(await keyHierarchyStatus(s.ctx([s.w1.wk]))).toMatchObject({ initialised: true, healthy: true, problem: null });
    expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
    expect((await s.db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event LIKE 'encryption.%'")).map((r) => r.event)).toEqual(['encryption.initialised']);
  });

  it('never creates a second hierarchy: a repeated or concurrent initialisation is refused and changes nothing', async () => {
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    const before = await snapshot(s);
    expect(await codeOf(initialiseKeyHierarchy(s.ctx([s.w1.wk]), generateRecoveryKey()))).toBe('already_initialised');
    expect(await snapshot(s)).toEqual(before);

    const t = await setup();
    const results = await Promise.allSettled([initialiseKeyHierarchy(t.ctx([t.w1.wk]), t.rk), initialiseKeyHierarchy(t.ctx([t.w1.wk]), generateRecoveryKey())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((failed.reason as CryptoError).code).toBe('already_initialised');
    expect([await t.count('content_key_hierarchy'), await t.count('content_key_versions'), await t.count('content_key_server_copies')]).toEqual([1, 3, 3]);
    expect(await t.count("audit_logs WHERE event = 'encryption.initialised'")).toBe(1);
  });

  it('refuses without a configured server wrapping key, and for anyone but the bound owner', async () => {
    const s = await setup();
    expect(await codeOf(initialiseKeyHierarchy(s.ctx([]), s.rk))).toBe('no_wrapping_key');
    expect(await codeOf(initialiseKeyHierarchy({ ...s.ctx([s.w1.wk]), userId: 'someone-else' }, s.rk))).toBe('inconsistent_key_records');
    expect(await codeOf(loadKeyHierarchy(s.ctx([s.w1.wk])))).toBe('not_initialised');
    expect(await s.count('content_key_hierarchy')).toBe(0);
  });

  it('an interrupted initialisation leaves nothing behind, and can simply be retried', async () => {
    const s = await setup();
    await expect(initialiseKeyHierarchy(s.ctx([s.w1.wk], interrupted(s.db)), s.rk)).rejects.toThrow();
    expect([await s.count('content_key_hierarchy'), await s.count('content_key_versions'), await s.count('content_key_server_copies')]).toEqual([0, 0, 0]);
    expect(await s.count("audit_logs WHERE event LIKE 'encryption.%'")).toBe(0);
    expect((await keyHierarchyStatus(s.ctx([s.w1.wk]))).problem).toBe('not_initialised');
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    expect((await keyHierarchyStatus(s.ctx([s.w1.wk]))).healthy).toBe(true);
  });
});

describe('F10.2 reload, versions and the server wrapping key', () => {
  it('reloads the same keys after a restart (a new process on the same database file)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-f10-'));
    dirs.push(dir);
    const path = join(dir, 'keys.db');
    const first = await setup(path);
    const keys = await initialiseKeyHierarchy(first.ctx([first.w1.wk]), first.rk);
    const stored = await encryptField(keys.dataKeys, field(first.userId), 'written before the restart');
    // "Restart": a second app on the same file, with the wrapping key loaded again from its configured text.
    const second = createTestApp({ dbPath: path, migrate: false });
    const reloaded = await loadKeyHierarchy({ db: second.db, userId: first.userId, wrapKeys: [await importServerWrappingKey('w1', first.w1.secret)] });
    expect(await decryptField(reloaded.dataKeys, field(first.userId), stored)).toBe('written before the restart');
  });

  it('adds new key versions only with the recovery key; old versions keep decrypting, and new writes use the newest', async () => {
    const s = await setup();
    const keys = await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    const old = await encryptField(keys.dataKeys, field(s.userId), 'under dk1');
    expect(await codeOf(addKeyVersion(s.ctx([s.w1.wk]), 'dk', generateRecoveryKey()))).toBe('key_check_failed');
    expect(await addKeyVersion(s.ctx([s.w1.wk]), 'dk', s.rk)).toEqual({ version: 'dk2' });
    expect(await addKeyVersion(s.ctx([s.w1.wk]), 'ik', s.rk)).toEqual({ version: 'ik2' });
    const now = await loadKeyHierarchy(s.ctx([s.w1.wk]));
    expect([now.dataKeys.current, now.indexKeys.current, now.lookupKeys.current]).toEqual(['dk2', 'ik2', 'lk1']);
    expect(await decryptField(now.dataKeys, field(s.userId), old)).toBe('under dk1');
    expect((await encryptField(now.dataKeys, field(s.userId), 'x')).split(':')[2]).toBe('dk2');
    const status = await keyHierarchyStatus(s.ctx([s.w1.wk]));
    expect(status.versions.map((v) => [v.version, v.current, v.recoveryCopy])).toEqual([
      ['dk1', false, true], ['dk2', true, true], ['ik1', false, true], ['ik2', true, true], ['lk1', true, true],
    ]);
  });

  it('rotates the server wrapping key without changing the keys: resumable, idempotent, then the old copies can be retired', async () => {
    const s = await setup();
    const keys = await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    await addKeyVersion(s.ctx([s.w1.wk]), 'dk', s.rk);
    const stored = await encryptField((await loadKeyHierarchy(s.ctx([s.w1.wk]))).dataKeys, field(s.userId), 'under dk2');
    const w2 = await wrapper('w2');
    // An interrupted rotation writes nothing; the old key keeps working.
    await expect(rotateServerWrappingKey(s.ctx([w2.wk, s.w1.wk], interrupted(s.db)))).rejects.toThrow();
    expect(await s.count("content_key_server_copies WHERE wrapper_id = 'w2'")).toBe(0);
    expect(await rotateServerWrappingKey(s.ctx([w2.wk, s.w1.wk]))).toEqual({ added: 4 });
    expect(await rotateServerWrappingKey(s.ctx([w2.wk, s.w1.wk]))).toEqual({ added: 0 });
    expect(await codeOf(retireServerWrappingKey(s.ctx([w2.wk, s.w1.wk]), 'w2'))).toBe('wrapping_key_in_use');
    expect(await retireServerWrappingKey(s.ctx([w2.wk, s.w1.wk]), 'w1')).toEqual({ retired: 4 });
    expect(await s.count("content_key_server_copies WHERE wrapper_id = 'w1' AND wrapped = '' AND retired_at IS NOT NULL")).toBe(4);
    const rotated = await loadKeyHierarchy(s.ctx([w2.wk]));
    expect(await decryptField(rotated.dataKeys, field(s.userId), stored)).toBe('under dk2');
    expect([keys.dataKeys.current, rotated.dataKeys.current]).toEqual(['dk1', 'dk2']);
    expect(await codeOf(loadKeyHierarchy(s.ctx([s.w1.wk])))).toBe('no_usable_server_copy');
    expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
  });

  it('refuses to retire a wrapping key that would leave any version without another working copy', async () => {
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    const w2 = await wrapper('w2');
    expect(await codeOf(retireServerWrappingKey(s.ctx([w2.wk, s.w1.wk]), 'w1'))).toBe('wrapping_key_in_use');
    expect(await s.count('content_key_server_copies WHERE retired_at IS NOT NULL')).toBe(0);
  });
});

describe('F10.2 recovery with the offline recovery key alone', () => {
  it('recovers every version after the server wrapping key is lost, verifies them all, and the old data decrypts', async () => {
    const s = await setup();
    const keys = await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    const before = await encryptField(keys.dataKeys, field(s.userId), 'written before the loss');
    await addKeyVersion(s.ctx([s.w1.wk]), 'dk', s.rk);
    const w2 = await wrapper('w2'); // the replacement; w1 is gone
    expect(await codeOf(loadKeyHierarchy(s.ctx([w2.wk])))).toBe('no_usable_server_copy');
    // A wrong recovery key is refused before anything is read or written.
    const untouched = await snapshot(s);
    expect(await codeOf(recoverWithRecoveryKey(s.ctx([w2.wk]), generateRecoveryKey()))).toBe('key_check_failed');
    expect(await snapshot(s)).toEqual(untouched);
    expect(await recoverWithRecoveryKey(s.ctx([w2.wk]), s.rk)).toEqual({ versions: 4 });
    const recovered = await loadKeyHierarchy(s.ctx([w2.wk]));
    expect(await decryptField(recovered.dataKeys, field(s.userId), before)).toBe('written before the loss');
    expect(recovered.dataKeys.current).toBe('dk2');
    // Repeating the recovery adds nothing; the lost key's copies can then be retired without the lost key.
    expect(await recoverWithRecoveryKey(s.ctx([w2.wk]), s.rk)).toEqual({ versions: 4 });
    expect(await s.count("content_key_server_copies WHERE wrapper_id = 'w2'")).toBe(4);
    expect(await retireServerWrappingKey(s.ctx([w2.wk]), 'w1')).toEqual({ retired: 4 });
    const events = (await s.db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event LIKE 'encryption.%' ORDER BY chain_seq")).map((r) => r.event);
    expect(events).toEqual(['encryption.initialised', 'encryption.key_version_added', 'encryption.recovered', 'encryption.recovered', 'encryption.wrapping_key_retired']);
  });

  it('reports nothing as recovered unless every version verifies: one damaged recovery copy stops it, with nothing written', async () => {
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    await s.db.run('DROP TRIGGER content_key_versions_fixed'); // simulate corruption below the application
    const victim = (await s.db.first<{ id: string; recovery_copy: string }>("SELECT id, recovery_copy FROM content_key_versions WHERE purpose = 'lk'"))!;
    await s.db.run('UPDATE content_key_versions SET recovery_copy = ? WHERE id = ?', [victim.recovery_copy.slice(0, -2) + (victim.recovery_copy.endsWith('AA') ? 'BB' : 'AA'), victim.id]);
    const w2 = await wrapper('w2');
    const before = await snapshot(s);
    expect(['authentication_failed', 'malformed_ciphertext']).toContain(await codeOf(recoverWithRecoveryKey(s.ctx([w2.wk]), s.rk)));
    expect(await snapshot(s)).toEqual(before);
    // The server path is independent and still works.
    expect((await loadKeyHierarchy(s.ctx([s.w1.wk]))).lookupKeys.current).toBe('lk1');
  });

  it('cannot recover when both the server wrapping key and the recovery key are lost', async () => {
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    const w9 = await wrapper('w9');
    expect(await codeOf(loadKeyHierarchy(s.ctx([w9.wk])))).toBe('no_usable_server_copy');
    expect(await codeOf(recoverWithRecoveryKey(s.ctx([w9.wk]), generateRecoveryKey()))).toBe('key_check_failed');
    expect(await s.count("content_key_server_copies WHERE wrapper_id = 'w9'")).toBe(0);
  });
});

describe('F10.2 damaged, missing or inconsistent records fail closed', () => {
  it('a corrupted server copy, a wrong key-check value, a missing version or a damaged canary is refused, never replaced', async () => {
    const corruptions: [string, (s: S) => Promise<void>, string[]][] = [
      ['server copy', async (s) => {
        await s.db.run('DROP TRIGGER content_key_server_copies_retire');
        const c = (await s.db.first<{ key_id: string; wrapped: string }>('SELECT key_id, wrapped FROM content_key_server_copies LIMIT 1'))!;
        await s.db.run('UPDATE content_key_server_copies SET wrapped = ? WHERE key_id = ?', [c.wrapped.slice(0, -2) + (c.wrapped.endsWith('AA') ? 'BB' : 'AA'), c.key_id]);
      }, ['authentication_failed', 'malformed_ciphertext']],
      ['key-check value', async (s) => {
        await s.db.run('DROP TRIGGER content_key_versions_fixed');
        await s.db.run("UPDATE content_key_versions SET kcv = '00000000000000000000000000000000' WHERE purpose = 'ik'");
      }, ['key_check_failed']],
      ['missing version', async (s) => {
        await s.db.run('DROP TRIGGER content_key_versions_no_delete');
        await s.db.run('DROP TRIGGER content_key_server_copies_no_delete');
        const id = (await s.db.first<{ id: string }>("SELECT id FROM content_key_versions WHERE purpose = 'lk'"))!.id;
        await s.db.run('DELETE FROM content_key_server_copies WHERE key_id = ?', [id]);
        await s.db.run('DELETE FROM content_key_versions WHERE id = ?', [id]);
      }, ['inconsistent_key_records']],
      ['missing server copy', async (s) => {
        await s.db.run('DROP TRIGGER content_key_server_copies_no_delete');
        await s.db.run("DELETE FROM content_key_server_copies WHERE key_id = (SELECT id FROM content_key_versions WHERE purpose = 'dk')");
      }, ['no_usable_server_copy']],
      ['canary', async (s) => {
        await s.db.run('DROP TRIGGER content_key_hierarchy_fixed');
        await s.db.run("UPDATE content_key_hierarchy SET canary_mac = 'hmac:v1:ik1:' || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, 64)");
      }, ['canary_failed']],
    ];
    for (const [name, corrupt, expected] of corruptions) {
      const s = await setup();
      await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
      await corrupt(s);
      const before = await snapshot(s);
      expect(expected, name).toContain(await codeOf(loadKeyHierarchy(s.ctx([s.w1.wk]))));
      const status = await keyHierarchyStatus(s.ctx([s.w1.wk]));
      expect(status.healthy, name).toBe(false);
      expect(expected, name).toContain(status.problem);
      // Nothing regenerates or repairs keys silently: no new key version and nothing re-initialised.
      expect(await codeOf(initialiseKeyHierarchy(s.ctx([s.w1.wk]), generateRecoveryKey()))).toBe('already_initialised');
      expect(await codeOf(addKeyVersion(s.ctx([s.w1.wk]), 'dk', s.rk)), name).toBeTruthy();
      expect(await snapshot(s), name).toEqual(before);
    }
  });

  it('the database refuses changes to key records, gaps in version numbers and malformed copies', async () => {
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    await expect(s.db.run("UPDATE content_key_versions SET kcv = kcv WHERE purpose = 'dk'")).rejects.toThrow(/key_version_immutable/);
    await expect(s.db.run('DELETE FROM content_key_versions')).rejects.toThrow(/key_version_immutable/);
    await expect(s.db.run('UPDATE content_key_hierarchy SET format = 1')).rejects.toThrow(/key_hierarchy_immutable/);
    await expect(s.db.run('DELETE FROM content_key_hierarchy')).rejects.toThrow(/key_hierarchy_immutable|FOREIGN KEY/);
    await expect(
      s.db.run("INSERT INTO content_key_versions (id, user_id, purpose, version, seq, recovery_copy, kcv, created_at) VALUES ('x', ?, 'dk', 'dk3', 3, 'wrap:v1:rk:x', ?, 'n')", [s.userId, '0'.repeat(32)]),
    ).rejects.toThrow(/invalid_key_version/);
    const key = (await s.db.first<{ id: string }>("SELECT id FROM content_key_versions WHERE purpose = 'dk'"))!.id;
    await expect(s.db.run("INSERT INTO content_key_server_copies (key_id, wrapper_id, wrapped, created_at) VALUES (?, 'w5', 'wrap:v1:w6:abc', 'n')", [key])).rejects.toThrow(/CHECK/);
    await expect(s.db.run("INSERT INTO content_key_server_copies (key_id, wrapper_id, wrapped, created_at) VALUES (?, 'rk', 'wrap:v1:rk:abc', 'n')", [key])).rejects.toThrow(/CHECK/);
    await expect(s.db.run("UPDATE content_key_server_copies SET wrapped = 'wrap:v1:w1:other' WHERE key_id = ?", [key])).rejects.toThrow(/invalid_server_copy/);
    await expect(s.db.run('DELETE FROM content_key_server_copies')).rejects.toThrow(/invalid_server_copy/);
  });
});

describe('F10.2 key material never leaks', () => {
  it('keeps keys, wrapped copies and key-check values out of audit metadata, errors, status reports, API responses and the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const s = await setup();
    await initialiseKeyHierarchy(s.ctx([s.w1.wk]), s.rk);
    await addKeyVersion(s.ctx([s.w1.wk]), 'ik', s.rk);
    const w2 = await wrapper('w2');
    await rotateServerWrappingKey(s.ctx([w2.wk, s.w1.wk]));
    await recoverWithRecoveryKey(s.ctx([w2.wk]), s.rk);
    const errors: string[] = [];
    for (const attempt of [() => loadKeyHierarchy(s.ctx([])), () => recoverWithRecoveryKey(s.ctx([w2.wk]), generateRecoveryKey()), () => initialiseKeyHierarchy(s.ctx([w2.wk]), s.rk)]) {
      try {
        await attempt();
      } catch (error) {
        errors.push(String(error), JSON.stringify(error));
      }
    }
    const secrets = (await s.db.all<{ v: string }>('SELECT recovery_copy AS v FROM content_key_versions UNION ALL SELECT kcv FROM content_key_versions UNION ALL SELECT wrapped FROM content_key_server_copies UNION ALL SELECT recovery_kcv FROM content_key_hierarchy UNION ALL SELECT canary FROM content_key_hierarchy'))
      .map((r) => r.v)
      .filter(Boolean);
    secrets.push(s.w1.secret, w2.secret, toBase64Url(s.rk), Array.from(s.rk, (b) => b.toString(16).padStart(2, '0')).join(''));
    const audit = (await s.db.all<{ metadata: string }>('SELECT metadata FROM audit_logs')).map((r) => r.metadata).join('\n');
    const status = JSON.stringify(await keyHierarchyStatus(s.ctx([w2.wk])));
    const api = await (await client(s.app, s.token)('GET', '/security/status')).text();
    for (const haystack of [audit, status, api, errors.join('\n')]) {
      for (const secret of secrets) expect(haystack.includes(secret)).toBe(false);
      expect(haystack).not.toMatch(/wrap:v1:|enc:v1:/);
    }
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });
});
