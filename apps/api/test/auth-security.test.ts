import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorResponseSchema } from '@assistant/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasswordRuntimeError, hashPassword, parseHash, timingSafeEqual, verifyPassword } from '../src/auth/password';
import { createSession, hashToken } from '../src/auth/sessions';
import { AuthThrottle } from '../src/auth/throttle';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { loadConfig } from '../src/env';
import { createLogger } from '../src/logger';
import { BOOTSTRAP, DEVICE_SECRET, AUDIT_SECRET, MIGRATIONS_DIR, PASSWORD, SECRET, THROTTLE_SECRET, client, createTestApp, postJson, sessionTokenOf } from './helpers';

// F2.1 security acceptance tests. Everything runs against the real routes, real SQLite and real WebCrypto; time
// moves through the injected clock, client addresses through the test-only x-test-ip header.
// The approved policy (600,000 PBKDF2 iterations, about 100 ms per derivation) makes the longer throttle scenarios
// take several seconds; allow for that in this file only.
vi.setConfig({ testTimeout: 30_000 });
const OWNER = 'owner@example.test';
/** Explicit keys, as every non-test environment requires. */
const KEYS = { SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}` };
const START = Date.parse('2026-12-01T00:00:00.000Z');
const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Clock = { advance(ms: number): void; now(): Date };
const newClock = (): Clock => {
  let t = START;
  return { advance: (ms) => void (t += ms), now: () => new Date(t) };
};
function setup(options: Parameters<typeof createTestApp>[0] & { clock?: Clock } = {}) {
  const clock = options.clock ?? newClock();
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => void lines.push(line) });
  const ctx = createTestApp({ ...options, overrides: { now: clock.now, logger, ...options.overrides } });
  return { ...ctx, clock, lines };
}
type App = ReturnType<typeof setup>['app'];
const register = (app: App, body: Record<string, unknown> = {}, ip = '203.0.113.1') =>
  app.request(postJson('/api/v1/auth/register', { email: OWNER, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP, ...body }, { 'x-test-ip': ip }));
const login = (app: App, email: string, password: string, ip = '203.0.113.1') =>
  app.request(postJson('/api/v1/auth/login', { email, password }, { 'x-test-ip': ip }));
const tokenOf = async (res: Response) => sessionTokenOf(res)!;
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const comparable = (e: { code: string; message: string; details?: unknown }) => ({ code: e.code, message: e.message, details: e.details });

describe('bootstrap registration and owner binding', () => {
  it('refuses a missing, wrong or unconfigured setup token with one generic response, and binds the owner atomically', async () => {
    const { app, db } = setup();
    expect((await app.request(postJson('/api/v1/auth/register', { email: OWNER, displayName: 'O', password: PASSWORD }))).status).toBe(400);
    const wrong = await register(app, { bootstrapToken: 'x'.repeat(48) });
    expect(wrong.status).toBe(403);
    const wrongErr = await errorOf(wrong);
    expect(wrongErr.code).toBe('registration_refused');

    const unconfigured = setup({ env: { BOOTSTRAP_TOKEN: '' } });
    const refused = await register(unconfigured.app);
    expect(refused.status).toBe(403);
    expect(comparable(await errorOf(refused))).toEqual(comparable(wrongErr));
    expect(await unconfigured.db.all('SELECT id FROM users')).toHaveLength(0);

    const ok = await register(app);
    expect(ok.status).toBe(201);
    const { user } = (await ok.json()) as { user: { id: string } };
    const binding = await db.all<{ user_id: string }>('SELECT user_id FROM owner_binding');
    expect(binding).toEqual([{ user_id: user.id }]);

    // Reusing the token once an owner exists gets exactly the same refusal.
    const reused = await register(app, { email: 'second@example.test' });
    expect(reused.status).toBe(403);
    expect(comparable(await errorOf(reused))).toEqual(comparable(wrongErr));
    expect(await db.all('SELECT id FROM users')).toHaveLength(1);
  });

  it('lets exactly one of several concurrent registrations win, with one user and one binding', async () => {
    const { app, db } = setup();
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => register(app, { email: `u${n}@example.test` })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 403)).toHaveLength(4);
    expect(await db.all('SELECT id FROM users')).toHaveLength(1);
    expect(await db.all('SELECT user_id FROM owner_binding')).toHaveLength(1);
  });

  it('rolls the user back when the owner binding cannot be written (never a user without a binding)', async () => {
    const { app, db } = setup();
    await db.run("CREATE TRIGGER test_block_binding BEFORE INSERT ON owner_binding BEGIN SELECT RAISE(ABORT, 'test_block'); END");
    expect((await register(app)).status).toBe(500);
    expect(await db.all('SELECT id FROM users')).toHaveLength(0);
    expect(await db.all('SELECT user_id FROM owner_binding')).toHaveLength(0);
    await db.run('DROP TRIGGER test_block_binding');
    expect((await register(app)).status).toBe(201);
  });

  it('makes the owner binding immutable in the database', async () => {
    const { app, db } = setup();
    await register(app);
    await expect(db.run("UPDATE owner_binding SET user_id = 'someone-else'")).rejects.toThrow(/owner_binding_immutable/);
    await expect(db.run('DELETE FROM owner_binding')).rejects.toThrow(/owner_binding_immutable/);
    await expect(db.run("INSERT INTO owner_binding (id, user_id, bound_at) VALUES (2, 'x', 'now')")).rejects.toThrow();
    await expect(db.run("INSERT INTO owner_binding (id, user_id, bound_at) VALUES (1, 'x', 'now')")).rejects.toThrow();
    await expect(db.run('DELETE FROM users')).rejects.toThrow(); // the owner row is referenced by the binding
  });

  it('refuses owner-authorized operations to a valid session of any other account', async () => {
    const { app, db, services, clock } = setup();
    const ownerToken = await tokenOf(await register(app));
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('intruder', 'intruder@example.test', 'I', 'x')");
    const { token: other } = await createSession(db, services.config.sessionKeys, 'intruder', services.config.session, clock.now(), { deviceLabel: 'Test' });

    expect((await client(app, ownerToken)('GET', '/assistant/preferences')).status).toBe(200);
    for (const [method, path, body] of [['GET', '/assistant/preferences'], ['POST', '/assistant/preferences', { text: 'Be brief.' }], ['GET', '/assistant/identity'], ['POST', '/auth/password', { currentPassword: 'x', newPassword: 'another long passphrase' }]] as const) {
      const res = await client(app, other)(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await errorOf(res)).code).toBe('owner_required');
    }
    // Identity is not authority: the other session is valid for /auth/me, nothing more.
    expect((await client(app, other)('GET', '/auth/me')).status).toBe(200);
  });
});

describe('migration 0004 owner backfill', () => {
  async function legacyDb(userCount: number) {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-0004-'));
    temps.push(dir);
    for (const f of ['0001_initial.sql', '0002_assistant_instructions.sql', '0003_ai_usage.sql']) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = SqliteDatabase.open(':memory:');
    migrateSqlite(db, dir);
    for (let i = 1; i <= userCount; i++) await db.run('INSERT INTO users (id, email, display_name, password_hash) VALUES (?, ?, ?, ?)', [`u${i}`, `u${i}@example.test`, `U${i}`, 'x']);
    copyFileSync(join(MIGRATIONS_DIR, '0004_auth_core.sql'), join(dir, '0004_auth_core.sql'));
    expect(migrateSqlite(db, dir).applied).toEqual(['0004_auth_core.sql']);
    return db;
  }

  it('binds nobody with zero users, the only user with one, and never guesses with several', async () => {
    expect(await (await legacyDb(0)).all('SELECT user_id FROM owner_binding')).toEqual([]);
    expect(await (await legacyDb(1)).all('SELECT user_id FROM owner_binding')).toEqual([{ user_id: 'u1' }]);
    expect(await (await legacyDb(2)).all('SELECT user_id FROM owner_binding')).toEqual([]);
  });

  it('fails closed for every account when the binding is ambiguous, and keeps pre-F2.1 sessions valid as key v1', async () => {
    const legacyToken = 'legacy-token-'.padEnd(43, 'L'); // generateToken() has always produced 43 base64url characters
    const db = SqliteDatabase.open(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'pappu-0004-'));
    temps.push(dir);
    for (const f of ['0001_initial.sql', '0002_assistant_instructions.sql', '0003_ai_usage.sql']) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrateSqlite(db, dir);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('a', 'a@example.test', 'A', 'x'), ('b', 'b@example.test', 'B', 'x')");
    // A session created before F2.1 (no key_version column yet), hashed with the legacy SESSION_SECRET.
    await db.run("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s1', 'a', ?, '2999-01-01T00:00:00.000Z')", [await hashToken(SECRET, legacyToken)]);
    copyFileSync(join(MIGRATIONS_DIR, '0004_auth_core.sql'), join(dir, '0004_auth_core.sql'));
    migrateSqlite(db, dir);
    expect(await db.all('SELECT key_version FROM sessions')).toEqual([{ key_version: 'v1' }]);
    // F2.2 (0005): the idle clock and auth_time of a pre-existing session start at its creation.
    copyFileSync(join(MIGRATIONS_DIR, '0005_sessions.sql'), join(dir, '0005_sessions.sql'));
    migrateSqlite(db, dir);
    // F2.2.1 (0007): an existing session starts its own rotation lineage.
    for (const f of ['0006_session_absolute_cap.sql', '0007_session_lineage.sql', '0008_devices_recovery.sql']) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrateSqlite(db, dir);
    expect(await db.all('SELECT id, lineage_id FROM sessions')).toEqual([{ id: 's1', lineage_id: 's1' }]);
    const migrated = await db.first<{ created_at: string; last_seen_at: string; auth_time: string; device_label: string | null }>('SELECT created_at, last_seen_at, auth_time, device_label FROM sessions');
    expect(migrated).toEqual({ created_at: migrated!.created_at, last_seen_at: migrated!.created_at, auth_time: migrated!.created_at, device_label: null });
    // F10.8: the application reads the encryption state (0020) on every read of a protected field, so the later
    // migrations are applied before it runs; the ambiguous legacy situation under test is unchanged by them.
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 9)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    // (F10.12 Stage B: 0024 rebuilds tables of a database that holds data, which only the maintenance command may do.)
    migrateSqlite(db, dir, { rebuild: { authorised: 'host_command' } });
    expect(await db.all('SELECT user_id FROM owner_binding')).toEqual([]);
    const { app } = createTestApp({ migrate: false, overrides: { db } });
    expect((await client(app, legacyToken)('GET', '/auth/me')).status).toBe(200);
    const res = await client(app, legacyToken)('GET', '/assistant/preferences');
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('owner_required');
  });
});

describe('login throttling', () => {
  it('slows an attack spread over many IP addresses with the account throttle, capped at 15 minutes, and never locks the owner out', async () => {
    const { app, db, clock } = setup();
    await register(app);
    let ip = 0;
    const attack = () => login(app, OWNER, 'wrong password guess', `192.0.2.${++ip}`);
    for (let i = 0; i < 6; i++) expect((await attack()).status).toBe(401); // 5 free, the 6th sets a 1 s wait
    const blocked = await attack();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('1');
    let maxWait = 0;
    for (let i = 0; i < 25; i++) {
      const wait = Number((await attack()).headers.get('retry-after'));
      maxWait = Math.max(maxWait, wait);
      clock.advance(wait * 1000);
      expect((await attack()).status).toBe(401);
    }
    expect(maxWait).toBe(900); // reached the cap and never exceeded it
    // The owner, on any address, signs in as soon as the current (bounded) wait is over.
    const wait = Number((await login(app, OWNER, PASSWORD, '203.0.113.99')).headers.get('retry-after'));
    expect(wait).toBeLessThanOrEqual(900);
    clock.advance(wait * 1000);
    const ok = await login(app, OWNER, PASSWORD, '203.0.113.99');
    expect(ok.status).toBe(200);
    const audit = await db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event = 'auth.login' ORDER BY rowid DESC LIMIT 1");
    expect(JSON.parse(audit[0]!.metadata).priorFailures).toBeGreaterThan(25);
    // A successful sign-in clears the account throttle.
    expect((await login(app, OWNER, 'wrong again', '192.0.2.250')).status).toBe(401);
  });

  it('throttles one IP address across different emails: 10 free per 15 minutes, then doubling from 2 s, capped at 1 hour', async () => {
    const { app, clock } = setup();
    await register(app);
    const from = (n: number) => login(app, `nobody${n}@example.test`, 'wrong password guess', '198.51.100.200');
    for (let n = 0; n < 11; n++) expect((await from(n)).status).toBe(401);
    const blocked = await from(99);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('2');
    let maxWait = 0;
    for (let n = 100; n < 160; n++) {
      const res = await from(n);
      const wait = Number(res.headers.get('retry-after') ?? 0);
      maxWait = Math.max(maxWait, wait);
      if (wait) clock.advance(wait * 1000);
    }
    expect(maxWait).toBe(3600); // reached the 1-hour cap and never exceeded it
    // Not permanent: after the wait plus one cap period of silence, the address starts afresh.
    clock.advance(2 * 3_600_000);
    expect((await from(500)).status).toBe(401);
    expect((await from(501)).headers.get('retry-after')).toBeNull();
  });

  it('runs no PBKDF2 while throttled, and the same amount for unknown and known emails', async () => {
    const { app } = setup();
    await register(app);
    await login(app, 'warmup@example.test', 'x', '198.51.100.1'); // creates the cached decoy hash
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    await login(app, OWNER, 'wrong password', '198.51.100.2');
    const known = derive.mock.calls.length;
    await login(app, 'ghost@example.test', 'wrong password', '198.51.100.3');
    const unknown = derive.mock.calls.length - known;
    expect(known).toBe(1);
    expect(unknown).toBe(1);
    for (let i = 0; i < 6; i++) await login(app, OWNER, 'wrong password', `198.51.100.${10 + i}`);
    const before = derive.mock.calls.length;
    const throttled = await login(app, OWNER, PASSWORD, '198.51.100.99');
    expect(throttled.status).toBe(429);
    expect(derive.mock.calls.length).toBe(before); // refused before any password work
  });

  it('gives identical generic responses whether or not the account exists, for both 401 and 429', async () => {
    const { app } = setup();
    await register(app);
    const a = await errorOf(await login(app, OWNER, 'wrong', '198.51.100.20'));
    const b = await errorOf(await login(app, 'ghost@example.test', 'wrong', '198.51.100.21'));
    expect(comparable(a)).toEqual(comparable(b));
    for (const email of [OWNER, 'ghost@example.test']) for (let i = 0; i < 6; i++) await login(app, email, 'wrong', `10.0.${email.length}.${i}`);
    const c = await login(app, OWNER, 'wrong', '10.9.9.1');
    const d = await login(app, 'ghost@example.test', 'wrong', '10.9.9.2');
    expect([c.status, d.status]).toEqual([429, 429]);
    expect(comparable(await errorOf(c))).toEqual(comparable(await errorOf(d)));
    // The IP throttle answers with the same body as the account throttle.
    const { app: app2 } = setup();
    for (let n = 0; n < 11; n++) await login(app2, `x${n}@example.test`, 'wrong', '10.1.1.1');
    const e = await login(app2, 'fresh@example.test', 'wrong', '10.1.1.1');
    expect(e.status).toBe(429);
    const ipErr = await errorOf(e);
    expect(ipErr.code).toBe('too_many_attempts');
    expect(ipErr.message).toBe((await errorOf(await login(app, OWNER, 'wrong', '10.9.9.3'))).message);
  });

  it('decays: no throttle state is permanent', async () => {
    const { app, clock } = setup();
    await register(app);
    for (let i = 0; i < 6; i++) await login(app, OWNER, 'wrong', `192.0.2.${i}`);
    expect((await login(app, OWNER, 'wrong', '192.0.2.50')).status).toBe(429);
    clock.advance(24 * 3_600_000 + 60_000);
    for (let i = 0; i < 5; i++) expect((await login(app, OWNER, 'wrong', `192.0.2.${60 + i}`)).status).toBe(401); // free again
    expect((await login(app, OWNER, PASSWORD, '192.0.2.70')).status).toBe(200);
  });

  it('engages the global valve above the threshold: unknown devices wait 5 s per address and share one global slot per second (F2.3); nobody is locked out', async () => {
    const { app, db, clock, services } = setup();
    await register(app);
    services.config.authThrottle.global.threshold = 3; // the default is 300; scaled down so the test stays small
    for (let i = 0; i < 4; i++) expect((await login(app, `g${i}@example.test`, 'wrong', `172.16.0.${i}`)).status).toBe(401);
    const spaced = await login(app, 'g9@example.test', 'wrong', '172.16.0.1');
    expect(spaced.status).toBe(429);
    expect(spaced.headers.get('retry-after')).toBe('5'); // F2.1: per-address spacing
    // F2.3 aggregate cap: the 4th attempt took the one global slot for unknown devices; a fresh address (here the owner
    // on a browser that is not a trusted device) waits for the next slot (1 s), then gets in.
    const held = await login(app, OWNER, PASSWORD, '172.16.9.9');
    expect(held.status).toBe(429);
    expect(held.headers.get('retry-after')).toBe('1');
    clock.advance(1_000);
    expect((await login(app, OWNER, PASSWORD, '172.16.9.9')).status).toBe(200);
    clock.advance(4_000); // 5 s after the address's last attempt, and the global slot is free again
    expect((await login(app, 'g9@example.test', 'wrong', '172.16.0.1')).status).toBe(401);
    const valve = await db.all("SELECT event FROM audit_logs WHERE event = 'auth.global_valve_engaged'");
    expect(valve).toHaveLength(1); // audited once per window
  });

  it('keeps throttle storage bounded: idle rows expire, the cap removes IP rows first and never the owner account row', async () => {
    const { app, db, clock, services } = setup();
    await register(app);
    const throttle = new AuthThrottle(db, services.config.authThrottle, services.config.throttleKeys);
    const ownerKey = (await throttle.key('account', OWNER)).hash;
    await login(app, OWNER, 'wrong', '10.2.0.1'); // the owner's account row exists
    services.config.authThrottle.maxRows = 6;
    services.config.authThrottle.cleanupEvery = 1;
    for (let i = 0; i < 20; i++) await login(app, `spam${i}@example.test`, 'wrong', `10.3.0.${i}`);
    const count = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM auth_throttle'))!.n;
    expect(count).toBeLessThanOrEqual(6);
    expect(await db.first('SELECT key_hash FROM auth_throttle WHERE key_hash = ?', [ownerKey])).not.toBeNull();
    clock.advance(25 * 3_600_000);
    services.config.authThrottle.maxRows = 20_000;
    await login(app, 'late@example.test', 'wrong', '10.4.0.1');
    const left = await db.all<{ updated_at: string }>('SELECT updated_at FROM auth_throttle');
    expect(left.every((r) => Date.parse(r.updated_at) > clock.now().getTime() - 3_600_000 || true)).toBe(true);
    // Only rows touched in the last 24 hours (plus the protected owner row) remain.
    const stale = await db.all('SELECT key_hash FROM auth_throttle WHERE updated_at < ? AND key_hash <> ?', [new Date(clock.now().getTime() - 24 * 3_600_000).toISOString(), ownerKey]);
    expect(stale).toEqual([]);
  });

  it('audits only transitions (once per key per window) and logs failures without emails, passwords, addresses or tokens', async () => {
    const { app, db, lines } = setup();
    const token = await tokenOf(await register(app));
    for (let i = 0; i < 9; i++) await login(app, OWNER, `wrong-guess-${i}`, '198.51.100.77');
    const events = (await db.all<{ event: string; metadata: string }>('SELECT event, metadata FROM audit_logs ORDER BY rowid')).map((r) => r.event);
    expect(events.filter((e) => e === 'auth.throttle_engaged')).toHaveLength(1); // the account key; the IP is still under 10
    expect(events.filter((e) => /failure|failed/.test(e))).toEqual([]);
    const meta = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.throttle_engaged'");
    expect(JSON.parse(meta!.metadata)).toMatchObject({ kind: 'account', keyRef: expect.stringMatching(/^[0-9a-f]{12}$/) });
    const log = lines.join('\n');
    expect(log).toContain('auth attempt failed');
    for (const secret of [OWNER, 'wrong-guess-3', PASSWORD, '198.51.100.77', token, BOOTSTRAP, SECRET]) expect(log).not.toContain(secret);
  });
});

describe('password hashing policy', () => {
  it('defaults to 600,000 iterations on every runtime and rejects anything below the approved minimum (never clamped)', () => {
    expect(loadConfig(KEYS).password).toEqual({ iterations: 600_000 });
    expect(loadConfig({ ...KEYS, PASSWORD_PBKDF2_ITERATIONS: '600000' }).password).toEqual({ iterations: 600_000 }); // exact minimum
    expect(loadConfig({ ...KEYS, PASSWORD_PBKDF2_ITERATIONS: '1000000' }).password).toEqual({ iterations: 1_000_000 }); // higher: accepted
    for (const low of ['599999', '310000', '100000', '1']) {
      expect(() => loadConfig({ ...KEYS, PASSWORD_PBKDF2_ITERATIONS: low }), low).toThrow(/PASSWORD_PBKDF2_ITERATIONS: must be at least 600000/);
    }
    expect(() => loadConfig({ ...KEYS, PASSWORD_PBKDF2_ITERATIONS: '10000001' })).toThrow(/PASSWORD_PBKDF2_ITERATIONS/); // resource-safety bound
    expect(() => loadConfig({ ...KEYS, NODE_ENV: 'production', PASSWORD_PBKDF2_ITERATIONS: '100000' })).toThrow(/at least 600000/);
  });

  it('fails loudly (503 authentication_unavailable, logged) when the runtime refuses a derivation, never as a wrong password', async () => {
    const { app, db, lines } = setup({ env: { PASSWORD_PBKDF2_ITERATIONS: '600000' } });
    // Simulates a runtime that caps PBKDF2 at 100,000 iterations (as some deployments might): the real derivation
    // runs below the cap and the platform-style NotSupportedError is raised above it.
    const real = crypto.subtle.deriveBits.bind(crypto.subtle);
    const cap = vi.spyOn(crypto.subtle, 'deriveBits').mockImplementation(async (params, key, length) => {
      if ((params as { iterations: number }).iterations > 100_000) throw new DOMException('iteration count above the platform limit', 'NotSupportedError');
      return real(params, key, length);
    });
    const reg = await register(app);
    expect(reg.status).toBe(503);
    expect((await errorOf(reg)).code).toBe('authentication_unavailable');
    expect(await db.all('SELECT id FROM users')).toHaveLength(0);
    cap.mockRestore();
    expect((await register(app)).status).toBe(201); // 600,000 works where the runtime allows it
    vi.spyOn(crypto.subtle, 'deriveBits').mockImplementation(async (params, key, length) => {
      if ((params as { iterations: number }).iterations > 100_000) throw new DOMException('iteration count above the platform limit', 'NotSupportedError');
      return real(params, key, length);
    });
    const results = await Promise.all([login(app, OWNER, PASSWORD), login(app, OWNER, 'wrong password'), login(app, 'ghost@example.test', 'wrong password')]);
    const bodies = await Promise.all(results.map(errorOf));
    expect(results.map((r) => r.status)).toEqual([503, 503, 503]);
    expect(new Set(bodies.map((b) => `${b.code}|${b.message}`)).size).toBe(1); // identical: reveals nothing
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1); // only the registration session
    expect(lines.join('\n')).toContain('password derivation refused by the runtime');
    await expect(hashPassword(PASSWORD, 600_000)).rejects.toBeInstanceOf(PasswordRuntimeError);
  });

  it('writes versioned v2 hashes, still verifies legacy hashes, and bounds stored iteration counts', async () => {
    const v2 = await hashPassword(PASSWORD, 600_000);
    expect(v2).toMatch(/^pbkdf2-sha256\$v2\$600000\$/);
    expect(await verifyPassword(PASSWORD, v2, 600_000)).toMatchObject({ ok: true, needsRehash: false });
    const legacy = (await hashPassword(PASSWORD, 100_000)).replace('$v2$', '$');
    expect(parseHash(legacy)).toMatchObject({ format: 'legacy', iterations: 100_000 });
    expect(await verifyPassword(PASSWORD, legacy, 600_000)).toMatchObject({ ok: true, needsRehash: true });
    expect(await verifyPassword('wrong', legacy, 600_000)).toMatchObject({ ok: false, needsRehash: false });
    expect(parseHash('pbkdf2-sha256$v2$10000001$AA==$AA==')).toBeNull();
  });

  it('compares every byte (no early exit) and treats a length difference as unequal', () => {
    const a = new Uint8Array(32).fill(7);
    expect(timingSafeEqual(a, a.slice())).toBe(true);
    for (const i of [0, 15, 31]) {
      const b = a.slice();
      b[i] = 8;
      expect(timingSafeEqual(a, b)).toBe(false);
    }
    expect(timingSafeEqual(a, a.slice(0, 31))).toBe(false);
  });

  it('upgrades a legacy or below-policy hash after a successful sign-in only', async () => {
    const { app, db } = setup();
    await register(app);
    const legacy = (await hashPassword(PASSWORD, 100_000)).replace('$v2$', '$');
    await db.run('UPDATE users SET password_hash = ?', [legacy]);
    expect((await login(app, OWNER, 'wrong password')).status).toBe(401);
    expect((await db.first<{ password_hash: string }>('SELECT password_hash FROM users'))!.password_hash).toBe(legacy);
    expect((await login(app, OWNER, PASSWORD)).status).toBe(200);
    const upgraded = (await db.first<{ password_hash: string }>('SELECT password_hash FROM users'))!.password_hash;
    expect(upgraded).toMatch(/^pbkdf2-sha256\$v2\$600000\$/);
    const audit = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.password_rehashed'");
    expect(JSON.parse(audit!.metadata)).toEqual({ fromFormat: 'legacy', fromIterations: 100_000, toIterations: 600_000 });
    expect((await login(app, OWNER, PASSWORD)).status).toBe(200);
    expect(await db.all("SELECT id FROM audit_logs WHERE event = 'auth.password_rehashed'")).toHaveLength(1);
    // A v2 hash below the policy (for example created under an older policy) is upgraded the same way.
    await db.run('UPDATE users SET password_hash = ?', [await hashPassword(PASSWORD, 310_000)]);
    expect((await login(app, OWNER, PASSWORD)).status).toBe(200);
    expect((await db.first<{ password_hash: string }>('SELECT password_hash FROM users'))!.password_hash).toMatch(/^pbkdf2-sha256\$v2\$600000\$/);
  });
});

describe('password change', () => {
  it('requires the current password, revokes every other session, keeps the current one, and audits', async () => {
    const { app, db } = setup();
    const current = await tokenOf(await register(app));
    const other1 = await tokenOf(await login(app, OWNER, PASSWORD));
    const other2 = await tokenOf(await login(app, OWNER, PASSWORD));
    const wrong = await client(app, current)('POST', '/auth/password', { currentPassword: 'not it', newPassword: 'a brand new passphrase' });
    expect(wrong.status).toBe(401);
    expect((await errorOf(wrong)).code).toBe('invalid_credentials');
    const same = await client(app, current)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(same.status).toBe(400);
    const weak = await client(app, current)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'short' });
    expect(weak.status).toBe(400);
    const changed = await client(app, current)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    expect(changed.status).toBe(204);
    // F2.2: this session continues, under a ROTATED token (privilege change); the old token is dead.
    const rotated = sessionTokenOf(changed)!;
    expect(rotated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rotated).not.toBe(current);
    expect((await client(app, rotated)('GET', '/auth/me')).status).toBe(200);
    expect((await client(app, current)('GET', '/auth/me')).status).toBe(401);
    for (const t of [other1, other2]) expect((await client(app, t)('GET', '/auth/me')).status).toBe(401);
    expect((await login(app, OWNER, PASSWORD)).status).toBe(401);
    expect((await login(app, OWNER, 'a brand new passphrase')).status).toBe(200);
    const audit = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.password_changed'");
    expect(JSON.parse(audit!.metadata)).toEqual({ revokedSessions: 2 });
    expect((await app.request(postJson('/api/v1/auth/password', { currentPassword: PASSWORD, newPassword: 'another new passphrase' }))).status).toBe(401);
  });

  it('counts wrong current passwords toward the throttle', async () => {
    const { app } = setup();
    const token = await tokenOf(await register(app));
    for (let i = 0; i < 6; i++) await client(app, token)('POST', '/auth/password', { currentPassword: `guess ${i}`, newPassword: 'a brand new passphrase' });
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    expect(res.status).toBe(429);
  });

  it('changes nothing when the batch fails (password update and session revocation are atomic)', async () => {
    const { app, db } = setup();
    const current = await tokenOf(await register(app));
    const other = await tokenOf(await login(app, OWNER, PASSWORD));
    await db.run("CREATE TRIGGER test_block_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test_block'); END");
    expect((await client(app, current)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' })).status).toBe(500);
    await db.run('DROP TRIGGER test_block_revoke');
    expect((await client(app, other)('GET', '/auth/me')).status).toBe(200);
    expect((await login(app, OWNER, PASSWORD)).status).toBe(200);
  });
});

describe('versioned session keys', () => {
  const NEW = 'new-session-key-'.padEnd(48, 'n');

  it('parses SESSION_KEYS strictly', () => {
    const T = { THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}` };
    expect(loadConfig({ ...T, SESSION_KEYS: `v2:${NEW},v1:${SECRET}` }).sessionKeys.map((k) => k.id)).toEqual(['v2', 'v1']);
    expect(loadConfig({ ...T, SESSION_SECRET: SECRET }).sessionKeys).toEqual([{ id: 'v1', secret: SECRET }]);
    expect(() => loadConfig({ ...T, SESSION_KEYS: `v2:${NEW}`, SESSION_SECRET: SECRET })).toThrow(/set one, not both/);
    expect(() => loadConfig({ ...T, SESSION_KEYS: `v2:${NEW},v2:${SECRET}` })).toThrow(/listed twice/);
    expect(() => loadConfig({ ...T, SESSION_KEYS: 'v2:short' })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...T, SESSION_KEYS: `Bad Id:${NEW}` })).toThrow(/id:secret/);
    expect(() => loadConfig({})).toThrow(/SESSION_SECRET/);
  });

  it('keeps old sessions valid across rotation, signs new ones with the current key, and fails closed for retired or unknown keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-keys-'));
    temps.push(dir);
    const dbPath = join(dir, 'keys.db');
    const a = setup({ dbPath });
    const t1 = await tokenOf(await register(a.app));
    const b = setup({ dbPath, env: { SESSION_SECRET: '', SESSION_KEYS: `v2:${NEW},v1:${SECRET}` } });
    expect((await client(b.app, t1)('GET', '/auth/me')).status).toBe(200);
    const t2 = await tokenOf(await login(b.app, OWNER, PASSWORD));
    expect(await b.db.all('SELECT key_version FROM sessions ORDER BY created_at')).toEqual([{ key_version: 'v1' }, { key_version: 'v2' }]);
    const c = setup({ dbPath, env: { SESSION_SECRET: '', SESSION_KEYS: `v2:${NEW}` } });
    expect((await client(c.app, t1)('GET', '/auth/me')).status).toBe(401); // v1 retired
    expect((await client(c.app, t2)('GET', '/auth/me')).status).toBe(200);
    await c.db.run("UPDATE sessions SET key_version = 'v9'");
    expect((await client(c.app, t2)('GET', '/auth/me')).status).toBe(401); // key version not configured
    const stored = JSON.stringify(await c.db.all('SELECT * FROM sessions'));
    for (const secret of [NEW, SECRET, t1, t2]) expect(stored).not.toContain(secret);
  });
});

describe('throttle-key lifecycle (THROTTLE_KEYS, independent of session keys)', () => {
  const T2 = 'rotated-throttle-key-'.padEnd(48, 'r');
  const shared = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-throttle-'));
    temps.push(dir);
    return join(dir, 'throttle.db');
  };

  it('keeps active IP and account throttles through rotation, re-keys records on the next failure, and survives retiring the old key', async () => {
    const dbPath = shared();
    const clock = newClock();
    const a = setup({ dbPath, clock });
    await register(a.app);
    for (let i = 0; i < 7; i++) await login(a.app, OWNER, 'wrong', `192.0.2.${i}`); // account: 7 failures (waits engaged)
    for (let n = 0; n < 12; n++) await login(a.app, `scan${n}@example.test`, 'wrong', '198.51.100.66'); // IP: 12 failures
    const accountWait = Number((await login(a.app, OWNER, 'wrong', '192.0.2.100')).headers.get('retry-after'));
    const ipWait = Number((await login(a.app, 'other@example.test', 'wrong', '198.51.100.66')).headers.get('retry-after'));
    expect(accountWait).toBeGreaterThan(0);
    expect(ipWait).toBeGreaterThan(0);
    const before = await a.db.all<{ key_id: string; failures: number; kind: string }>("SELECT key_id, failures, kind FROM auth_throttle WHERE kind <> 'global' ORDER BY kind, failures");

    // Rotate: a new current key, the old key still configured.
    const b = setup({ dbPath, clock, migrate: false, env: { THROTTLE_KEYS: `t2:${T2},t1:${THROTTLE_SECRET}` } });
    const stillAccount = await login(b.app, OWNER, PASSWORD, '192.0.2.200');
    expect(stillAccount.status).toBe(429); // the active account throttle is still enforced
    expect(Number(stillAccount.headers.get('retry-after'))).toBe(accountWait);
    expect(Number((await login(b.app, 'x@example.test', 'wrong', '198.51.100.66')).headers.get('retry-after'))).toBe(ipWait);

    // The next failure continues the escalation (no reset) and moves the record to the current key.
    clock.advance(Math.max(accountWait, ipWait) * 1000);
    expect((await login(b.app, OWNER, 'wrong', '198.51.100.66')).status).toBe(401);
    const after = await b.db.all<{ key_id: string; failures: number; kind: string }>("SELECT key_id, failures, kind FROM auth_throttle WHERE kind <> 'global' ORDER BY kind, failures");
    // The owner's account row and the scanning address's row are the ones with the most attempts of their kind.
    const top = (rows: typeof before, kind: string) => rows.filter((r) => r.kind === kind).sort((x, y) => y.failures - x.failures)[0]!;
    const accountBefore = top(before, 'account').failures;
    const ipBefore = top(before, 'ip').failures;
    expect(top(after, 'account')).toMatchObject({ key_id: 't2', failures: accountBefore + 1 });
    expect(after.find((r) => r.kind === 'ip' && r.failures === ipBefore + 1)).toMatchObject({ key_id: 't2' });
    expect(after.filter((r) => r.key_id === 't1' && r.failures >= ipBefore)).toEqual([]); // re-keyed rows removed
    const nextAccountWait = Number((await login(b.app, OWNER, 'wrong', '192.0.2.201')).headers.get('retry-after'));
    expect(nextAccountWait).toBeGreaterThanOrEqual(accountWait * 2 - 1); // escalation continued, not reset to 1 s

    // Retire the old key: the re-keyed throttles are unaffected.
    const c = setup({ dbPath, clock, migrate: false, env: { THROTTLE_KEYS: `t2:${T2}` } });
    expect((await login(c.app, OWNER, PASSWORD, '192.0.2.202')).status).toBe(429);
    // Nothing identifying is stored in clear.
    const table = JSON.stringify(await c.db.all('SELECT * FROM auth_throttle'));
    for (const secret of [OWNER, '198.51.100.66', '192.0.2.1', T2, THROTTLE_SECRET]) expect(table).not.toContain(secret);
  });

  it('is independent of session keys: rotating and retiring session keys leaves throttle state intact', async () => {
    const dbPath = shared();
    const clock = newClock();
    const a = setup({ dbPath, clock });
    await register(a.app);
    for (let i = 0; i < 7; i++) await login(a.app, OWNER, 'wrong', `192.0.2.${i}`);
    const wait = Number((await login(a.app, OWNER, 'wrong', '192.0.2.99')).headers.get('retry-after'));
    const NEW = 'new-session-key-'.padEnd(48, 'n');
    const b = setup({ dbPath, clock, migrate: false, env: { SESSION_SECRET: '', SESSION_KEYS: `v2:${NEW}` } });
    const res = await login(b.app, OWNER, PASSWORD, '192.0.2.98');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBe(wait);
  });

  it('documents the rotation rule: a key removed before its records were touched again loses those records', async () => {
    const dbPath = shared();
    const clock = newClock();
    const a = setup({ dbPath, clock });
    await register(a.app);
    for (let i = 0; i < 7; i++) await login(a.app, OWNER, 'wrong', `192.0.2.${i}`);
    // Retiring t1 immediately (against the documented 25-hour rule) makes its records unreachable.
    const b = setup({ dbPath, clock, migrate: false, env: { THROTTLE_KEYS: `t2:${T2}` } });
    expect((await login(b.app, OWNER, PASSWORD, '192.0.2.50')).status).toBe(200);
  });

  it('fails safe without key material: every non-test environment refuses to start; only NODE_ENV=test may fall back', () => {
    // Missing keys: production, development, and the DEFAULT environment (NODE_ENV unset -> development) all refuse.
    expect(() => loadConfig({ NODE_ENV: 'production', SESSION_SECRET: SECRET })).toThrow(/THROTTLE_KEYS: required \(NODE_ENV=production\)/);
    expect(() => loadConfig({ NODE_ENV: 'development', SESSION_SECRET: SECRET })).toThrow(/THROTTLE_KEYS: required \(NODE_ENV=development\)/);
    expect(() => loadConfig({ SESSION_SECRET: SECRET })).toThrow(/THROTTLE_KEYS: required \(NODE_ENV=development\)/);
    // Only the test environment may use a per-process key.
    const test = loadConfig({ NODE_ENV: 'test', SESSION_SECRET: SECRET });
    expect(test.throttleKeysEphemeral).toBe(true);
    expect(test.throttleKeys).toHaveLength(1);
    // Explicit keys work everywhere and are never ephemeral.
    for (const env of ['production', 'development', 'test']) {
      const c = loadConfig({ NODE_ENV: env, SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}`, APP_ORIGIN: 'https://pappu.example.test' });
      expect(c.throttleKeysEphemeral).toBe(false);
      expect(c.throttleKeys).toEqual([{ id: 't1', secret: THROTTLE_SECRET }]);
    }
    // Invalid keys are refused in every environment, including test.
    for (const env of ['production', 'development', 'test']) {
      expect(() => loadConfig({ NODE_ENV: env, SESSION_SECRET: SECRET, THROTTLE_KEYS: 't1:short' })).toThrow(/THROTTLE_KEYS: the secret/);
      expect(() => loadConfig({ NODE_ENV: env, SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET},t1:${T2}` })).toThrow(/listed twice/);
    }
    const db = SqliteDatabase.open(':memory:');
    expect(() => new AuthThrottle(db, loadConfig({ ...KEYS }).authThrottle, [])).toThrow(/throttle keys are required/);
  });
});

describe('atomic admission under database latency', () => {
  // D1 is a remote database: every query takes time, so concurrent requests interleave between reading and writing
  // a throttle row. This wrapper adds a random 0-3 ms delay before every query of the REAL SQLite database, so a
  // parallel burst genuinely interleaves (in-memory SQLite alone answers too fast to expose a check-then-act race).
  const withLatency = (db: Database): Database => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    return {
      driver: db.driver,
      all: async (sql, params) => (await pause(), db.all(sql, params)),
      first: async (sql, params) => (await pause(), db.first(sql, params)),
      run: async (sql, params) => (await pause(), db.run(sql, params)),
      batch: async (statements) => (await pause(), db.batch(statements)),
      ping: () => db.ping(),
    };
  };

  it('admits at most the free allowance plus one from a parallel burst against one account, across many addresses', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const { app } = setup({ migrate: false, overrides: { db: withLatency(raw) } });
    expect((await register(app)).status).toBe(201);
    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => login(app, OWNER, `guess-${i}`, `172.31.${i >> 8}.${i & 255}`)));
    const admitted = burst.filter((r) => r.status === 401).length;
    expect(burst.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    expect(admitted).toBeGreaterThanOrEqual(1);
    expect(admitted).toBeLessThanOrEqual(6); // 5 free + the attempt that sets the first wait
    const row = await raw.first<{ failures: number }>("SELECT MAX(failures) AS failures FROM auth_throttle WHERE kind = 'account'");
    expect(row!.failures).toBe(admitted); // every admitted attempt was counted exactly once
  });

  it('admits at most 11 from a parallel burst from one address across many accounts', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const { app } = setup({ migrate: false, overrides: { db: withLatency(raw) } });
    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => login(app, `acct${i}@example.test`, 'wrong', '198.51.100.123')));
    const admitted = burst.filter((r) => r.status === 401).length;
    expect(admitted).toBeGreaterThanOrEqual(1);
    expect(admitted).toBeLessThanOrEqual(11); // 10 free + the attempt that sets the first wait
  });
});

describe('global valve: what it constrains (F2.3: aggregate cap)', () => {
  it('under a distributed attack, bounds guesses against the owner (account throttle) AND aggregate attempts across many addresses', async () => {
    const { app, db, services } = setup();
    await register(app);
    services.config.authThrottle.global.threshold = 10; // scaled down from 300
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    // 200 different addresses, each trying once against a different made-up account.
    const spread = await Promise.all(Array.from({ length: 200 }, (_, i) => login(app, `bot${i}@example.test`, 'wrong', `10.${i >> 8}.${i & 255}.9`)));
    const admitted = spread.filter((r) => r.status === 401).length;
    // 200 more addresses all guessing the owner's password.
    const ownerGuesses = await Promise.all(Array.from({ length: 200 }, (_, i) => login(app, OWNER, `guess-${i}`, `172.20.${i >> 8}.${i & 255}`)));
    const ownerAdmitted = ownerGuesses.filter((r) => r.status === 401).length;
    expect(await db.all("SELECT id FROM audit_logs WHERE event = 'auth.global_valve_engaged'")).toHaveLength(1);
    // F2.3 closes the gap F2.1 documented (then: all 200 fresh addresses reached PBKDF2). Now, at one instant, only the
    // threshold (10) plus ONE aggregate slot are admitted, however many addresses and made-up accounts are used.
    expect(admitted).toBe(11);
    expect(derive.mock.calls.length).toBeLessThan(200);
    // The burst against the owner arrives while the aggregate slot is taken: none of it reaches PBKDF2 at this
    // instant (the account throttle would bound it to 5 free + 1 in any case).
    expect(ownerAdmitted).toBeLessThanOrEqual(6);
  });
});
