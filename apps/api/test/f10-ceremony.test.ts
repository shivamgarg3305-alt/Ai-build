// F10.3: the host-side recovery-key ceremonies, driven through a scripted terminal (the real flows, the real password
// check and real random keys; the test reads the key off the "screen" as the owner would). Synthetic data only.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPassword } from '../src/auth/password';
import { ACKNOWLEDGEMENT, runReplaceCeremony, runSetupCeremony, runVerifyCeremony, type CeremonyDeps, type CeremonyIO } from '../src/crypto/ceremony';
import { CryptoError, decryptField, encryptField, randomKeyBytes, toBase64Url, toHex } from '../src/crypto/content-crypto';
import { decodeRecoveryKey, generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { keyHierarchyStatus, loadKeyHierarchy, replaceRecoveryKey, verifyWithRecoveryKey, type KeyStoreContext } from '../src/crypto/key-store';
import type { Database } from '../src/db/types';
import { securityStatusSchema } from '@assistant/shared';
import { PASSWORD, client, createTestApp, registerOwner } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const KEY_PATTERN = /(?:[0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}/g;

afterEach(() => vi.restoreAllMocks());

type Answer = string | ((screen: string) => string) | Error;

/** A scripted terminal: answers in order (a function reads the screen so far), records everything written. */
function terminal(answers: Answer[]) {
  const out: string[] = [];
  const prompts: { question: string; secret: boolean }[] = [];
  const io: CeremonyIO = {
    write: (text) => void out.push(text),
    prompt: async (question, secret) => {
      out.push(question);
      prompts.push({ question, secret });
      const next = answers.shift();
      if (next === undefined) throw new Error(`unexpected prompt: ${question}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(out.join('')) : next;
    },
    clear: () => void out.push('<<CLEARED>>'),
  };
  return { io, screen: () => out.join(''), prompts, left: () => answers.length };
}
/** The last recovery key shown on the screen. */
const shownKey = (screen: string) => [...screen.matchAll(KEY_PATTERN)].at(-1)![0];

async function setup() {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const wkSecret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ env: { CONTENT_WRAP_KEYS: `w1:${wkSecret}` }, overrides: { now: clock.now } });
  const token = await registerOwner(app.app);
  const owner = (await app.db.first<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users'))!;
  const wk = await importServerWrappingKey('w1', wkSecret);
  const ctx = (db: Database = app.db): KeyStoreContext => ({ db, auditKeys: app.services.config.auditKeys, userId: owner.id, now: clock.now(), wrapKeys: [wk] });
  const deps = (io: CeremonyIO, db?: Database): CeremonyDeps => ({
    ctx: ctx(db),
    io,
    checkOwnerPassword: async (password) => (await verifyPassword(password, owner.password_hash, app.services.config.password.iterations)).ok,
  });
  const keyTables = async () => ({
    hierarchy: await app.db.all('SELECT * FROM content_key_hierarchy'),
    versions: await app.db.all('SELECT * FROM content_key_versions ORDER BY id'),
    copies: await app.db.all('SELECT * FROM content_key_server_copies ORDER BY key_id, wrapper_id'),
  });
  const events = async () => (await app.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event LIKE 'encryption.%' ORDER BY chain_seq"));
  return { ...app, clock, token, owner, wk, wkSecret, ctx, deps, keyTables, events };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Runs a complete, correct setup ceremony and returns the recovery key as shown. */
async function completedSetup(s: S): Promise<string> {
  const term = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
  expect(await runSetupCeremony(s.deps(term.io))).toBe('completed');
  return shownKey(term.screen());
}

const interrupted = (db: Database): Database => ({
  driver: db.driver,
  all: db.all.bind(db),
  first: db.first.bind(db),
  run: db.run.bind(db),
  ping: db.ping.bind(db),
  batch: (statements) => db.batch([...statements, { sql: 'INSERT INTO simulated_crash_table VALUES (1)' }]),
});

describe('F10.3 the first-time ceremony', () => {
  it('shows a fresh key once, needs the password, an acknowledgement and a correct re-entry, then sets up the keys', async () => {
    const s = await setup();
    const term = terminal([PASSWORD, ACKNOWLEDGEMENT, (screen) => shownKey(screen).toLowerCase().replace(/-/g, ' ')]);
    expect(await runSetupCeremony(s.deps(term.io))).toBe('completed');
    const screen = term.screen();
    const key = shownKey(screen);
    expect(screen.match(KEY_PATTERN)).toHaveLength(1); // shown exactly once
    expect(screen.indexOf(key)).toBeLessThan(screen.indexOf('<<CLEARED>>')); // and cleared before it is typed back
    expect(term.prompts.map((p) => p.secret)).toEqual([true, false, true]); // password and key are typed hidden
    expect(screen).toMatch(/That shows it was copied correctly, not that it is stored safely/);
    expect(screen).not.toMatch(/backed up|backup is safe/i);
    expect(await keyHierarchyStatus(s.ctx())).toMatchObject({ initialised: true, healthy: true });
    const init = (await s.events()).find((e) => e.event === 'encryption.initialised')!;
    expect(JSON.parse(init.metadata)).toMatchObject({ ceremony: 'retyped_confirmation', recoveryGeneration: 1 });
    // The key shown is the one that recovers the hierarchy.
    expect(await verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(key))).toEqual({ versions: 3, generation: 1 });
  });

  it('never shows a key again once set up, and does not even ask for the password', async () => {
    const s = await setup();
    await completedSetup(s);
    const term = terminal([]);
    expect(await runSetupCeremony(s.deps(term.io))).toBe('already_initialised');
    expect(term.screen()).not.toMatch(KEY_PATTERN);
    expect(term.prompts).toEqual([]);
  });

  it('stores nothing and shows no key when the password is wrong', async () => {
    const s = await setup();
    const term = terminal(['wrong one', 'wrong two', 'wrong three']);
    expect(await runSetupCeremony(s.deps(term.io))).toBe('authentication_failed');
    expect(term.screen()).not.toMatch(KEY_PATTERN);
    expect((await keyHierarchyStatus(s.ctx())).initialised).toBe(false);
  });

  it('stores nothing when the key is not acknowledged or not typed back correctly; the shown key becomes useless', async () => {
    const s = await setup();
    const noAck = terminal([PASSWORD, 'ok', 'yes', 'done']);
    expect(await runSetupCeremony(s.deps(noAck.io))).toBe('acknowledgement_missing');
    expect(noAck.screen()).toContain('<<CLEARED>>');
    const other = (await import('../src/crypto/key-wrapping')).encodeRecoveryKey(generateRecoveryKey());
    const wrong = terminal([PASSWORD, ACKNOWLEDGEMENT, await other, 'not a key at all', (screen) => shownKey(screen).replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))]);
    expect(await runSetupCeremony(s.deps(wrong.io))).toBe('confirmation_failed');
    expect(wrong.screen()).toMatch(/destroy every copy of it/);
    expect((await keyHierarchyStatus(s.ctx())).initialised).toBe(false);
    expect(await s.events()).toEqual([]);
  });

  it('an interrupted ceremony stores nothing; running it again shows a NEW key and completes; it reloads after a restart', async () => {
    const s = await setup();
    const first = terminal([PASSWORD, ACKNOWLEDGEMENT, new Error('terminal closed (Ctrl-C)')]);
    await expect(runSetupCeremony(s.deps(first.io))).rejects.toThrow(/terminal closed/);
    expect((await keyHierarchyStatus(s.ctx())).initialised).toBe(false);
    // An interruption during the database step itself leaves nothing either.
    const crash = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
    await expect(runSetupCeremony(s.deps(crash.io, interrupted(s.db)))).rejects.toThrow();
    expect(await s.keyTables()).toEqual({ hierarchy: [], versions: [], copies: [] });
    const key = await completedSetup(s);
    expect(key).not.toBe(shownKey(first.screen()));
    expect(key).not.toBe(shownKey(crash.screen()));
    // "Restart": everything loads again from the database with the configured wrapping key.
    const reloaded = await loadKeyHierarchy({ db: s.db, userId: s.owner.id, wrapKeys: [await importServerWrappingKey('w1', s.wkSecret)] });
    expect(reloaded.dataKeys.current).toBe('dk1');
  });

  it('concurrent ceremonies: exactly one sets up the keys; the other is told its key is not used', async () => {
    const s = await setup();
    const a = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
    const b = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
    const outcomes = await Promise.all([runSetupCeremony(s.deps(a.io)), runSetupCeremony(s.deps(b.io))]);
    expect([...outcomes].sort()).toEqual(['completed', 'superseded']);
    const loser = outcomes[0] === 'superseded' ? a : b;
    const winner = loser === a ? b : a;
    expect(loser.screen()).toMatch(/NOT used: destroy every copy/);
    await expect(verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(shownKey(loser.screen())))).rejects.toMatchObject({ code: 'key_check_failed' });
    await expect(verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(shownKey(winner.screen())))).resolves.toMatchObject({ versions: 3 });
    expect((await s.events()).filter((e) => e.event === 'encryption.initialised')).toHaveLength(1);
  });

  it('refuses without a configured server wrapping key', async () => {
    const s = await setup();
    const term = terminal([]);
    expect(await runSetupCeremony({ ...s.deps(term.io), ctx: { ...s.ctx(), wrapKeys: [] } })).toBe('no_wrapping_key');
  });
});

describe('F10.3 verification with the recovery key', () => {
  it('verifies every key version and the canary without changing anything, with a metadata-only audit entry', async () => {
    const s = await setup();
    const key = await completedSetup(s);
    const before = await s.keyTables();
    const term = terminal([PASSWORD, key]);
    expect(await runVerifyCeremony(s.deps(term.io))).toBe('completed');
    expect(term.screen()).toMatch(/opens all 3 key versions, and the canary check passed\. Nothing was changed\./);
    expect(term.screen()).not.toMatch(KEY_PATTERN); // the typed key is never echoed back
    expect(term.prompts.map((p) => p.secret)).toEqual([true, true]);
    expect(await s.keyTables()).toEqual(before);
    const verified = (await s.events()).filter((e) => e.event === 'encryption.recovery_key_verified');
    expect(verified.map((e) => JSON.parse(e.metadata))).toEqual([{ versionsVerified: 3, recoveryGeneration: 1 }]);
  });

  it('a wrong or mistyped key is refused, recorded as a failed check, and changes nothing', async () => {
    const s = await setup();
    await completedSetup(s);
    const before = await s.keyTables();
    const other = await (await import('../src/crypto/key-wrapping')).encodeRecoveryKey(generateRecoveryKey());
    const term = terminal([PASSWORD, other]);
    expect(await runVerifyCeremony(s.deps(term.io))).toBe('verification_failed');
    expect(term.screen()).toMatch(/This is not the recovery key for these encryption keys/);
    const garbled = terminal([PASSWORD, 'xx', 'yy', 'zz']);
    expect(await runVerifyCeremony(s.deps(garbled.io))).toBe('invalid_recovery_key');
    expect(await s.keyTables()).toEqual(before);
    expect((await s.events()).filter((e) => e.event === 'encryption.recovery_key_verification_failed').map((e) => JSON.parse(e.metadata))).toEqual([{ reason: 'key_check_failed' }]);
  });

  it('reports damaged or missing key versions instead of passing', async () => {
    for (const [name, damage, message] of [
      ['corrupted recovery copy', async (db: Database) => {
        await db.run('DROP TRIGGER content_key_versions_fixed');
        const v = (await db.first<{ id: string; recovery_copy: string }>("SELECT id, recovery_copy FROM content_key_versions WHERE purpose = 'ik'"))!;
        await db.run('UPDATE content_key_versions SET recovery_copy = ? WHERE id = ?', [v.recovery_copy.slice(0, -2) + (v.recovery_copy.endsWith('AA') ? 'BB' : 'AA'), v.id]);
      }, /damaged/],
      ['missing version', async (db: Database) => {
        await db.run('DROP TRIGGER content_key_versions_no_delete');
        await db.run('DROP TRIGGER content_key_server_copies_no_delete');
        const id = (await db.first<{ id: string }>("SELECT id FROM content_key_versions WHERE purpose = 'lk'"))!.id;
        await db.run('DELETE FROM content_key_server_copies WHERE key_id = ?', [id]);
        await db.run('DELETE FROM content_key_versions WHERE id = ?', [id]);
      }, /incomplete or inconsistent/],
    ] as const) {
      const s = await setup();
      const key = await completedSetup(s);
      await damage(s.db);
      const term = terminal([PASSWORD, key]);
      expect(await runVerifyCeremony(s.deps(term.io)), name).toBe('verification_failed');
      expect(term.screen(), name).toMatch(message);
    }
  });
});

describe('F10.3 replacing the recovery key', () => {
  it('needs the current key, verifies everything first, shows the new key once, and replaces it atomically; the data keys stay the same', async () => {
    const s = await setup();
    const oldKey = await completedSetup(s);
    const keysBefore = await loadKeyHierarchy(s.ctx());
    const sample = await encryptField(keysBefore.dataKeys, { table: 'memories', column: 'content', rowId: 'r1', ownerId: s.owner.id, recordVersion: 1 }, 'synthetic note');
    const before = await s.keyTables();
    const term = terminal([PASSWORD, oldKey, ACKNOWLEDGEMENT, shownKey]);
    expect(await runReplaceCeremony(s.deps(term.io))).toBe('completed');
    const newKey = shownKey(term.screen());
    expect(newKey).not.toBe(oldKey);
    expect(term.screen().match(KEY_PATTERN)).toHaveLength(1); // only the NEW key is ever shown
    expect(term.screen()).toMatch(/backups made BEFORE now still open with the OLD key/);
    const after = await s.keyTables();
    expect(after.copies).toEqual(before.copies); // server copies untouched
    expect((after.versions as { kcv: string }[]).map((v) => v.kcv)).toEqual((before.versions as { kcv: string }[]).map((v) => v.kcv)); // same keys
    expect((after.versions as { recovery_generation: number }[]).every((v) => v.recovery_generation === 2)).toBe(true);
    await expect(verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(oldKey))).rejects.toMatchObject({ code: 'key_check_failed' });
    expect(await verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(newKey))).toEqual({ versions: 3, generation: 2 });
    expect(await decryptField((await loadKeyHierarchy(s.ctx())).dataKeys, { table: 'memories', column: 'content', rowId: 'r1', ownerId: s.owner.id, recordVersion: 1 }, sample)).toBe('synthetic note');
    expect((await s.events()).filter((e) => e.event === 'encryption.recovery_key_replaced').map((e) => JSON.parse(e.metadata))).toEqual([{ recoveryGeneration: 2, versionsRewrapped: 3 }]);
  });

  it('never replaces a lost or wrong key: without the current key no new key is shown and nothing changes', async () => {
    const s = await setup();
    await completedSetup(s);
    const before = await s.keyTables();
    const wrong = await (await import('../src/crypto/key-wrapping')).encodeRecoveryKey(generateRecoveryKey());
    const term = terminal([PASSWORD, wrong]);
    expect(await runReplaceCeremony(s.deps(term.io))).toBe('verification_failed');
    expect(term.screen()).not.toMatch(KEY_PATTERN);
    expect(term.screen()).toMatch(/Your current recovery key stays in force/);
    expect(await s.keyTables()).toEqual(before);
  });

  it('a failed confirmation or an interrupted replacement leaves the current key fully valid', async () => {
    const s = await setup();
    const oldKey = await completedSetup(s);
    const before = await s.keyTables();
    const fail = terminal([PASSWORD, oldKey, ACKNOWLEDGEMENT, 'nope', 'nope', 'nope']);
    expect(await runReplaceCeremony(s.deps(fail.io))).toBe('confirmation_failed');
    await expect(replaceRecoveryKey(s.ctx(interrupted(s.db)), await decodeRecoveryKey(oldKey), generateRecoveryKey())).rejects.toThrow();
    expect(await s.keyTables()).toEqual(before);
    expect(await verifyWithRecoveryKey(s.ctx(), await decodeRecoveryKey(oldKey))).toEqual({ versions: 3, generation: 1 });
  });

  it('concurrent replacements: exactly one takes effect, and the hierarchy never mixes two recovery keys', async () => {
    const s = await setup();
    const oldKey = await decodeRecoveryKey(await completedSetup(s));
    const a = generateRecoveryKey();
    const b = generateRecoveryKey();
    const results = await Promise.allSettled([replaceRecoveryKey(s.ctx(), oldKey, a), replaceRecoveryKey(s.ctx(), oldKey, b)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason as CryptoError).code).toMatch(/key_conflict|key_check_failed/);
    const winner = results[0]!.status === 'fulfilled' ? a : b;
    const loser = winner === a ? b : a;
    expect(await verifyWithRecoveryKey(s.ctx(), winner)).toEqual({ versions: 3, generation: 2 });
    await expect(verifyWithRecoveryKey(s.ctx(), loser)).rejects.toMatchObject({ code: 'key_check_failed' });
    expect(new Set((await s.db.all<{ g: number }>('SELECT recovery_generation AS g FROM content_key_versions')).map((r) => r.g))).toEqual(new Set([2]));
    expect((await s.events()).filter((e) => e.event === 'encryption.recovery_key_replaced')).toHaveLength(1);
  });

  it('a replacement overtaken by another one at the last moment reports a conflict and records nothing as its own', async () => {
    const s = await setup();
    const oldKey = await decodeRecoveryKey(await completedSetup(s));
    const winner = generateRecoveryKey();
    let raced = false;
    // The competing replacement commits just before this one's batch runs (deterministic, not timing-dependent).
    const racing: Database = {
      driver: s.db.driver,
      all: s.db.all.bind(s.db),
      first: s.db.first.bind(s.db),
      run: s.db.run.bind(s.db),
      ping: s.db.ping.bind(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE content_key_hierarchy'))) {
          raced = true;
          await replaceRecoveryKey(s.ctx(), oldKey, winner);
        }
        return s.db.batch(statements);
      },
    };
    await expect(replaceRecoveryKey(s.ctx(racing), oldKey, generateRecoveryKey())).rejects.toMatchObject({ code: 'key_conflict' });
    expect(await verifyWithRecoveryKey(s.ctx(), winner)).toEqual({ versions: 3, generation: 2 });
    expect((await s.events()).filter((e) => e.event === 'encryption.recovery_key_replaced')).toHaveLength(1);
  });

  it('the database allows a replacement only as a whole: one generation step, a new key-check value, every copy at that generation', async () => {
    const s = await setup();
    await completedSetup(s);
    await expect(s.db.run('UPDATE content_key_hierarchy SET recovery_generation = 2')).rejects.toThrow(/key_hierarchy_immutable/);
    await expect(s.db.run("UPDATE content_key_hierarchy SET recovery_kcv = '00000000000000000000000000000000'")).rejects.toThrow(/key_hierarchy_immutable/);
    await expect(s.db.run("UPDATE content_key_hierarchy SET recovery_kcv = '00000000000000000000000000000000', recovery_generation = 3")).rejects.toThrow(/key_hierarchy_immutable/);
    await expect(s.db.run("UPDATE content_key_versions SET recovery_copy = 'wrap:v1:rk:x', recovery_generation = 2 WHERE purpose = 'dk'")).rejects.toThrow(/key_version_immutable/); // hierarchy still at 1
    // A mixed hierarchy (one copy from another generation) does not load.
    await s.db.run('DROP TRIGGER content_key_versions_fixed');
    await s.db.run("UPDATE content_key_versions SET recovery_generation = 2 WHERE purpose = 'lk'");
    await expect(loadKeyHierarchy(s.ctx())).rejects.toMatchObject({ code: 'inconsistent_key_records' });
  });
});

describe('F10.3 the recovery key never leaks, and the web app never handles it', () => {
  it('appears only in its one-time reveal: not in audit entries, the database, status reports, API responses or the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const s = await setup();
    const term = terminal([PASSWORD, ACKNOWLEDGEMENT, shownKey]);
    await runSetupCeremony(s.deps(term.io));
    const key = shownKey(term.screen());
    const verify = terminal([PASSWORD, key]);
    await runVerifyCeremony(s.deps(verify.io));
    const raw = await decodeRecoveryKey(key);
    const forms = [key, key.replace(/-/g, ''), toHex(raw), toBase64Url(raw)];
    const tables = await s.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    let everything = '';
    for (const { name } of tables) everything += JSON.stringify(await s.db.all(`SELECT * FROM "${name}"`));
    const api = client(s.app, s.token);
    const statusText = await (await api('GET', '/security/status')).text();
    for (const form of forms) {
      expect(everything.includes(form)).toBe(false);
      expect(statusText.includes(form)).toBe(false);
      expect(verify.screen().includes(form)).toBe(false);
    }
    expect(statusText).not.toMatch(/wrap:v1:|enc:v1:|hmac:v1:/);
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
    // No web route handles a recovery key.
    for (const [method, path] of [['GET', '/security/recovery-key'], ['POST', '/security/recovery-key'], ['POST', '/security/encryption/setup'], ['POST', '/security/encryption/verify']] as const) {
      expect((await api(method, path, method === 'POST' ? {} : undefined)).status, path).toBe(404);
    }
  });

  it('the security status reports the key state (no key material) and asks for a yearly recovery-key check', async () => {
    const s = await setup();
    const api = client(s.app, s.token);
    const before = securityStatusSchema.parse(await (await api('GET', '/security/status')).json());
    expect(before.encryption).toMatchObject({ initialised: false, healthy: false, problem: null, wrappingKeyConfigured: true, recoveryGeneration: null });
    expect(before.warnings.map((w) => w.code)).not.toContain('recovery_key_check_due');
    await completedSetup(s);
    const ready = securityStatusSchema.parse(await (await api('GET', '/security/status')).json());
    expect(ready.encryption).toMatchObject({ initialised: true, healthy: true, keyVersions: 3, recoveryGeneration: 1, lastRecoveryCheckAt: new Date(START).toISOString() });
    expect(ready.warnings.map((w) => w.code)).not.toContain('recovery_key_check_due');
    s.clock.advance(366 * DAY);
    const later = securityStatusSchema.parse(await (await client(s.app, await (await import('./helpers')).loginOwner(s.app))('GET', '/security/status')).json());
    expect(later.warnings.map((w) => w.code)).toContain('recovery_key_check_due');
  });

  it('the host command refuses to run when its input or output is redirected', () => {
    const cli = fileURLToPath(new URL('../src/security/recovery-key-cli.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
    const run = (args: string[]) => spawnSync(tsx, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 60_000 });
    const refused = run(['setup']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/must run in an interactive terminal/);
    expect(refused.stdout).not.toMatch(KEY_PATTERN);
    expect(run(['bogus']).status).toBe(2);
  }, 90_000);
});
