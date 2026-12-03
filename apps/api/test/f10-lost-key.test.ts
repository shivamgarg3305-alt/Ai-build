// F10.4: replacing a LOST offline recovery key through the server wrapping key (host-side). Driven through a scripted
// terminal with the real password check and real random keys. Synthetic data only.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPassword } from '../src/auth/password';
import { ACKNOWLEDGEMENT, LOST_KEY_STATEMENT, runReplaceLostCeremony, runSetupCeremony, type CeremonyDeps, type CeremonyIO } from '../src/crypto/ceremony';
import { CryptoError, decryptField, encryptField, randomKeyBytes, toBase64Url, toHex, type FieldContext } from '../src/crypto/content-crypto';
import { decodeRecoveryKey, generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { loadKeyHierarchy, recoverWithRecoveryKey, replaceLostRecoveryKey, replaceRecoveryKey, verifyWithRecoveryKey, type KeyStoreContext } from '../src/crypto/key-store';
import type { Database } from '../src/db/types';
import { PASSWORD, client, createTestApp, registerOwner } from './helpers';

const KEY_PATTERN = /(?:[0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}/g;
const NOW = new Date('2026-12-03T12:00:00.000Z');
afterEach(() => vi.restoreAllMocks());

type Answer = string | ((screen: string) => string) | Error;
function terminal(answers: Answer[]) {
  const out: string[] = [];
  const io: CeremonyIO = {
    write: (text) => void out.push(text),
    prompt: async (question) => {
      out.push(question);
      const next = answers.shift();
      if (next === undefined) throw new Error(`unexpected prompt: ${question}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(out.join('')) : next;
    },
    clear: () => void out.push('<<CLEARED>>'),
  };
  return { io, screen: () => out.join('') };
}
const shownKey = (screen: string) => [...screen.matchAll(KEY_PATTERN)].at(-1)![0];

async function setup() {
  const wkSecret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ env: { CONTENT_WRAP_KEYS: `w1:${wkSecret}` } });
  const token = await registerOwner(app.app);
  const owner = (await app.db.first<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users'))!;
  const wk = await importServerWrappingKey('w1', wkSecret);
  const ctx = (db: Database = app.db, wrapKeys = [wk]): KeyStoreContext => ({ db, auditKeys: app.services.config.auditKeys, userId: owner.id, now: NOW, wrapKeys });
  const deps = (io: CeremonyIO, db?: Database): CeremonyDeps => ({
    ctx: ctx(db),
    io,
    checkOwnerPassword: async (password) => (await verifyPassword(password, owner.password_hash, app.services.config.password.iterations)).ok,
  });
  const setupTerm = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
  expect(await runSetupCeremony(deps(setupTerm.io))).toBe('completed');
  const lostKey = await decodeRecoveryKey(shownKey(setupTerm.screen())); // the key the owner then loses
  const sampleCtx: FieldContext = { table: 'memories', column: 'content', rowId: 'synthetic-1', ownerId: owner.id, recordVersion: 1 };
  const sample = await encryptField((await loadKeyHierarchy(ctx())).dataKeys, sampleCtx, 'synthetic note written before the loss');
  const keyTables = async () => ({
    hierarchy: await app.db.all('SELECT * FROM content_key_hierarchy'),
    versions: await app.db.all('SELECT * FROM content_key_versions ORDER BY id'),
    copies: await app.db.all('SELECT * FROM content_key_server_copies ORDER BY key_id, wrapper_id'),
  });
  const events = async () => app.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event LIKE 'encryption.%' ORDER BY chain_seq");
  return { ...app, token, owner, wk, wkSecret, ctx, deps, lostKey, sample, sampleCtx, keyTables, events };
}
type S = Awaited<ReturnType<typeof setup>>;

const replaceLost = (s: S, db?: Database) => {
  const term = terminal([PASSWORD, LOST_KEY_STATEMENT, ACKNOWLEDGEMENT, shownKey]);
  return { term, run: runReplaceLostCeremony(s.deps(term.io, db)) };
};
const interrupted = (db: Database): Database => ({
  driver: db.driver,
  all: db.all.bind(db),
  first: db.first.bind(db),
  run: db.run.bind(db),
  ping: db.ping.bind(db),
  batch: (statements) => db.batch([...statements, { sql: 'INSERT INTO simulated_crash_table VALUES (1)' }]),
});
/** The stored hierarchy must be exactly as before, and the previous recovery key must still open everything. */
async function unchangedAndOldKeyValid(s: S, before: Awaited<ReturnType<S['keyTables']>>) {
  expect(await s.keyTables()).toEqual(before);
  expect(await verifyWithRecoveryKey(s.ctx(), s.lostKey)).toEqual({ versions: 3, generation: 1 });
}

describe('F10.4 replacing a lost recovery key through the server wrapping key', () => {
  it('replaces it without the lost key: every version verified, keys and server copies unchanged, one generation step', async () => {
    const s = await setup();
    const before = await s.keyTables();
    const { term, run } = replaceLost(s);
    expect(await run).toBe('completed');
    const screen = term.screen();
    expect(screen.match(KEY_PATTERN)).toHaveLength(1); // the new key, shown once
    expect(screen.indexOf(shownKey(screen))).toBeLessThan(screen.indexOf('<<CLEARED>>'));
    expect(screen).toMatch(/Backups made before now still open with the lost key/);
    const newKey = await decodeRecoveryKey(shownKey(screen));
    const after = await s.keyTables();
    expect(after.copies).toEqual(before.copies); // server copies preserved
    const kcvs = (rows: unknown[]) => (rows as { kcv: string }[]).map((v) => v.kcv);
    expect(kcvs(after.versions)).toEqual(kcvs(before.versions)); // the same data, index and lookup keys
    expect((after.hierarchy[0] as { recovery_generation: number }).recovery_generation).toBe(2);
    expect((after.versions as { recovery_generation: number }[]).every((v) => v.recovery_generation === 2)).toBe(true);
    await expect(verifyWithRecoveryKey(s.ctx(), s.lostKey)).rejects.toMatchObject({ code: 'key_check_failed' });
    expect(await verifyWithRecoveryKey(s.ctx(), newKey)).toEqual({ versions: 3, generation: 2 });
    // Loading with the server key alone still works, and data written before still decrypts.
    expect(await decryptField((await loadKeyHierarchy(s.ctx())).dataKeys, s.sampleCtx, s.sample)).toBe('synthetic note written before the loss');
    const replaced = (await s.events()).filter((e) => e.event === 'encryption.lost_recovery_key_replaced');
    expect(replaced.map((e) => JSON.parse(e.metadata))).toEqual([{ recoveryGeneration: 2, versionsRewrapped: 3, method: 'server_wrapping_key' }]);
  });

  it('the new key alone fully recovers the archive later, even after the server wrapping key is also lost', async () => {
    const s = await setup();
    const { term, run } = replaceLost(s);
    expect(await run).toBe('completed');
    const newKey = await decodeRecoveryKey(shownKey(term.screen()));
    const w2 = await importServerWrappingKey('w2', toBase64Url(randomKeyBytes()));
    await expect(loadKeyHierarchy(s.ctx(s.db, [w2]))).rejects.toMatchObject({ code: 'no_usable_server_copy' });
    expect(await recoverWithRecoveryKey(s.ctx(s.db, [w2]), newKey)).toEqual({ versions: 3 });
    expect(await decryptField((await loadKeyHierarchy(s.ctx(s.db, [w2]))).dataKeys, s.sampleCtx, s.sample)).toBe('synthetic note written before the loss');
  });

  it('needs the account password and an explicit statement that the key is lost; otherwise nothing is shown or changed', async () => {
    const s = await setup();
    const before = await s.keyTables();
    const wrong = terminal(['nope', 'nope', 'nope']);
    expect(await runReplaceLostCeremony(s.deps(wrong.io))).toBe('authentication_failed');
    expect(wrong.screen()).not.toMatch(KEY_PATTERN);
    const noIntent = terminal([PASSWORD, 'yes']);
    expect(await runReplaceLostCeremony(s.deps(noIntent.io))).toBe('intent_not_confirmed');
    expect(noIntent.screen()).not.toMatch(KEY_PATTERN);
    await unchangedAndOldKeyValid(s, before);
  });
});

describe('F10.4 failure safety: abort before any change, never regenerate, the previous generation stays valid', () => {
  const damages: [string, (db: Database) => Promise<void>, RegExp][] = [
    ['missing server copy', async (db) => {
      await db.run('DROP TRIGGER content_key_server_copies_no_delete');
      await db.run("DELETE FROM content_key_server_copies WHERE key_id = (SELECT id FROM content_key_versions WHERE purpose = 'ik')");
    }, /cannot open the stored keys/],
    ['damaged server copy', async (db) => {
      await db.run('DROP TRIGGER content_key_server_copies_retire');
      const c = (await db.first<{ key_id: string; wrapped: string }>("SELECT key_id, wrapped FROM content_key_server_copies WHERE key_id = (SELECT id FROM content_key_versions WHERE purpose = 'dk')"))!;
      await db.run('UPDATE content_key_server_copies SET wrapped = ? WHERE key_id = ?', [c.wrapped.slice(0, -2) + (c.wrapped.endsWith('AA') ? 'BB' : 'AA'), c.key_id]);
    }, /damaged/],
    ['missing key version', async (db) => {
      await db.run('DROP TRIGGER content_key_versions_no_delete');
      await db.run('DROP TRIGGER content_key_server_copies_no_delete');
      const id = (await db.first<{ id: string }>("SELECT id FROM content_key_versions WHERE purpose = 'lk'"))!.id;
      await db.run('DELETE FROM content_key_server_copies WHERE key_id = ?', [id]);
      await db.run('DELETE FROM content_key_versions WHERE id = ?', [id]);
    }, /incomplete or inconsistent/],
    ['wrong key-check value', async (db) => {
      await db.run('DROP TRIGGER content_key_versions_fixed');
      await db.run("UPDATE content_key_versions SET kcv = '00000000000000000000000000000000' WHERE purpose = 'ik'");
    }, /Refused \(key_check_failed\)|not the recovery key/],
    ['damaged canary', async (db) => {
      await db.run('DROP TRIGGER content_key_hierarchy_fixed');
      await db.run("UPDATE content_key_hierarchy SET canary_mac = 'hmac:v1:ik1:' || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, 64)");
    }, /canary check/],
  ];

  it('stops before showing a new key when any server copy, version, key-check value or the canary fails', async () => {
    for (const [name, damage, message] of damages) {
      const s = await setup();
      await damage(s.db);
      const before = await s.keyTables();
      const { term, run } = replaceLost(s);
      expect(await run, name).toBe('verification_failed');
      expect(term.screen(), name).not.toMatch(KEY_PATTERN);
      expect(term.screen(), name).toMatch(message);
      expect(await s.keyTables(), name).toEqual(before); // nothing written, nothing regenerated
      expect((await s.events()).filter((e) => e.event.includes('replaced')), name).toEqual([]);
      // The store refuses on its own too, whatever the caller.
      await expect(replaceLostRecoveryKey(s.ctx(), generateRecoveryKey()), name).rejects.toBeInstanceOf(CryptoError);
      expect(await s.keyTables(), name).toEqual(before);
    }
  });

  it('a wrong server wrapping key (same id, different key) is refused before any change', async () => {
    const s = await setup();
    const before = await s.keyTables();
    const impostor = await importServerWrappingKey('w1', toBase64Url(randomKeyBytes()));
    await expect(replaceLostRecoveryKey(s.ctx(s.db, [impostor]), generateRecoveryKey())).rejects.toMatchObject({ code: 'authentication_failed' });
    await expect(replaceLostRecoveryKey(s.ctx(s.db, []), generateRecoveryKey())).rejects.toMatchObject({ code: 'no_usable_server_copy' });
    await unchangedAndOldKeyValid(s, before);
  });

  it('an interrupted replacement (terminal or database) leaves the previous generation fully valid', async () => {
    const s = await setup();
    const before = await s.keyTables();
    const closed = terminal([PASSWORD, LOST_KEY_STATEMENT, ACKNOWLEDGEMENT, new Error('terminal closed')]);
    await expect(runReplaceLostCeremony(s.deps(closed.io))).rejects.toThrow(/terminal closed/);
    const failed = terminal([PASSWORD, LOST_KEY_STATEMENT, ACKNOWLEDGEMENT, 'wrong', 'wrong', 'wrong']);
    expect(await runReplaceLostCeremony(s.deps(failed.io))).toBe('confirmation_failed');
    const crash = replaceLost(s, interrupted(s.db));
    expect(await crash.run).toBe('replacement_failed');
    expect(crash.term.screen()).toMatch(/previous recovery key generation is unchanged/);
    await expect(replaceLostRecoveryKey(s.ctx(interrupted(s.db)), generateRecoveryKey())).rejects.toThrow();
    await unchangedAndOldKeyValid(s, before);
  });

  it('a new recovery copy that does not unwrap is detected before anything is written (verification of the new copy)', async () => {
    // The wrap of the first key under the NEW recovery key comes out damaged (one flipped byte, as faulty hardware or a
    // bug would leave it). Only the pre-write verification of each new copy can catch this before the commit: without
    // it the damaged copy would be committed and the old generation replaced.
    for (const viaCeremony of [false, true]) {
      const s = await setup();
      const before = await s.keyTables();
      const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let damaged = 0;
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
        const out = new Uint8Array(await realEncrypt(algorithm as Parameters<typeof realEncrypt>[0], key, data as Uint8Array));
        if (damaged === 0 && (data as Uint8Array).byteLength === 32) {
          damaged++;
          out[0]! ^= 0x01;
        }
        return out.buffer;
      });
      if (viaCeremony) {
        const attempt = replaceLost(s);
        expect(await attempt.run).toBe('replacement_failed');
        expect(attempt.term.screen()).toMatch(/previous recovery key generation is unchanged/);
      } else {
        await expect(replaceLostRecoveryKey(s.ctx(), generateRecoveryKey())).rejects.toMatchObject({ code: 'authentication_failed' });
      }
      expect(damaged).toBe(1);
      vi.restoreAllMocks();
      await unchangedAndOldKeyValid(s, before);
      expect((await s.events()).filter((e) => e.event === 'encryption.lost_recovery_key_replaced')).toEqual([]);
    }
  });

  it('concurrent replacements: exactly one commits a single new generation; a late one reports a conflict and writes nothing', async () => {
    const s = await setup();
    const a = generateRecoveryKey();
    const b = generateRecoveryKey();
    const results = await Promise.allSettled([replaceLostRecoveryKey(s.ctx(), a), replaceLostRecoveryKey(s.ctx(), b)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results[0]!.status === 'fulfilled' ? a : b;
    expect(await verifyWithRecoveryKey(s.ctx(), winner)).toEqual({ versions: 3, generation: 2 });
    expect(new Set((await s.db.all<{ g: number }>('SELECT recovery_generation AS g FROM content_key_versions')).map((r) => r.g))).toEqual(new Set([2]));

    // Deterministic: a replacement (with the current key) commits just before this one's batch runs.
    const t = await setup();
    const other = generateRecoveryKey();
    let raced = false;
    const racing: Database = {
      driver: t.db.driver,
      all: t.db.all.bind(t.db),
      first: t.db.first.bind(t.db),
      run: t.db.run.bind(t.db),
      ping: t.db.ping.bind(t.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE content_key_hierarchy'))) {
          raced = true;
          await replaceRecoveryKey(t.ctx(), t.lostKey, other);
        }
        return t.db.batch(statements);
      },
    };
    await expect(replaceLostRecoveryKey(t.ctx(racing), generateRecoveryKey())).rejects.toMatchObject({ code: 'key_conflict' });
    expect(await verifyWithRecoveryKey(t.ctx(), other)).toEqual({ versions: 3, generation: 2 });
    expect((await t.events()).filter((e) => e.event === 'encryption.lost_recovery_key_replaced')).toEqual([]);
  });
});

describe('F10.4 no key leakage', () => {
  it('the new key appears only in its one-time reveal: not in the database, audit metadata, status output, API responses or the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const s = await setup();
    const { term, run } = replaceLost(s);
    expect(await run).toBe('completed');
    const key = shownKey(term.screen());
    const raw = await decodeRecoveryKey(key);
    const lost = await (await import('../src/crypto/key-wrapping')).encodeRecoveryKey(s.lostKey);
    const forms = [key, key.replace(/-/g, ''), toHex(raw), toBase64Url(raw), lost, toHex(s.lostKey), s.wkSecret];
    let everything = '';
    for (const { name } of await s.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")) everything += JSON.stringify(await s.db.all(`SELECT * FROM "${name}"`));
    const status = await (await client(s.app, s.token)('GET', '/security/status')).text();
    const afterReveal = term.screen().slice(term.screen().indexOf('<<CLEARED>>'));
    for (const form of forms) {
      expect(everything.includes(form)).toBe(false);
      expect(status.includes(form)).toBe(false);
      expect(afterReveal.includes(form)).toBe(false);
    }
    expect(JSON.parse(status).encryption).toMatchObject({ healthy: true, recoveryGeneration: 2 });
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });

  it('the host command knows replace-lost, and refuses it when input or output is redirected', () => {
    const cli = fileURLToPath(new URL('../src/security/recovery-key-cli.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
    const result = spawnSync(tsx, [cli, 'replace-lost'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 60_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/must run in an interactive terminal/);
  }, 90_000);
});
