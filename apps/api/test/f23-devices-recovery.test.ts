import { DEVICE_COOKIE, SESSION_COOKIE, errorResponseSchema } from '@assistant/shared';
import { describe, expect, it, vi } from 'vitest';
import { hashCode } from '../src/auth/recovery';
import type { Database } from '../src/db/types';
import { createLogger } from '../src/logger';
import { BOOTSTRAP, CSRF_HEADERS, PASSWORD, createTestApp } from './helpers';

// F2.3 acceptance tests: trusted devices, recovery codes and the aggregate throttle cap. Real routes, real SQLite,
// real WebCrypto at the approved 600,000-iteration policy; time moves through the injected clock. Concurrency tests
// add random latency to every database call, so parallel requests genuinely interleave between read and write.
vi.setConfig({ testTimeout: 60_000 });

const OWNER = 'owner@example.test';
const NEW_PASSWORD = 'a brand new passphrase';
const START = Date.parse('2026-12-01T00:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function setup() {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => void lines.push(line) });
  const ctx = createTestApp({ overrides: { now: clock.now, logger } });
  return { ...ctx, clock, lines };
}
type Ctx = ReturnType<typeof setup>;
type App = Ctx['app'];

/** A browser: keeps the session and device cookies exactly as Set-Cookie headers set and clear them. */
class Browser {
  cookies = new Map<string, string>();
  constructor(readonly ip = '203.0.113.10') {}
  header(): Record<string, string> {
    const pairs = [...this.cookies].map(([k, v]) => `${k}=${v}`);
    return { ...(pairs.length ? { cookie: pairs.join('; ') } : {}), 'x-test-ip': this.ip };
  }
  take(res: Response): Response {
    for (const h of res.headers.getSetCookie()) {
      const [pair, ...attrs] = h.split(';');
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at);
      const value = pair!.slice(at + 1);
      if (value === '' || attrs.some((a) => a.trim().toLowerCase() === 'max-age=0')) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }
  get session() {
    return this.cookies.get(SESSION_COOKIE);
  }
  get device() {
    return this.cookies.get(DEVICE_COOKIE);
  }
  async call(app: App, method: string, path: string, body?: unknown): Promise<Response> {
    return this.take(
      await app.request(`/api/v1${path}`, {
        method,
        headers: { ...this.header(), ...(method === 'GET' ? {} : CSRF_HEADERS), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }
}

const register = (app: App, b: Browser) => b.call(app, 'POST', '/auth/register', { email: OWNER, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP });
const login = (app: App, b: Browser, password = PASSWORD, email = OWNER) => b.call(app, 'POST', '/auth/login', { email, password });
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const devices = async (app: App, b: Browser) => ((await (await b.call(app, 'GET', '/auth/devices')).json()) as { devices: { id: string; label: string; current: boolean }[] }).devices;

/** Adds 0-3 ms of latency before every database call, so concurrent requests interleave. */
function withLatency(db: Database): Database {
  const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
  return {
    driver: db.driver,
    all: async (sql, params) => (await pause(), db.all(sql, params)),
    first: async (sql, params) => (await pause(), db.first(sql, params)),
    run: async (sql, params) => (await pause(), db.run(sql, params)),
    batch: async (statements) => (await pause(), db.batch(statements)),
    ping: () => db.ping(),
  };
}
function latencySetup() {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const base = createTestApp({ overrides: { now: clock.now, logger: createLogger({ level: 'silent' }) } });
  const slow = createTestApp({ migrate: false, overrides: { db: withLatency(base.db), now: clock.now, logger: createLogger({ level: 'silent' }), }, });
  return { app: slow.app, db: base.db, services: slow.services, clock };
}

describe('trusted devices: registration, cookie, storage and listing', () => {
  it('a successful sign-in registers the browser: HttpOnly __Host- cookie, only an HMAC stored, listed as this device', async () => {
    const { app, db } = setup();
    const b = new Browser();
    expect((await register(app, b)).status).toBe(201);
    expect(b.device).toBeUndefined(); // registration is not a sign-in: no device yet
    const res = await login(app, b);
    expect(res.status).toBe(200);
    const header = res.headers.getSetCookie().find((h) => h.startsWith(`${DEVICE_COOKIE}=`))!;
    const [pair, ...attrs] = header.split(';').map((p) => p.trim());
    expect(attrs.map((a) => a.split('=')[0]!.toLowerCase()).sort()).toEqual(['httponly', 'max-age', 'path', 'samesite', 'secure']);
    expect(attrs).toContain('SameSite=Strict');
    expect(attrs).toContain('Path=/');
    expect(attrs).toContain(`Max-Age=${180 * 24 * 60 * 60}`);
    const [id, secret] = pair!.slice(DEVICE_COOKIE.length + 1).split('.');
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Only the HMAC is stored; the secret is nowhere in the database or the body.
    const dump = JSON.stringify(await db.all('SELECT * FROM trusted_devices'));
    expect(dump).toContain(id!);
    expect(dump).not.toContain(secret!);
    expect(await res.clone().text()).not.toContain(secret!);
    // Listed, as the current device, with no secret or hash in the listing.
    const listRes = await b.call(app, 'GET', '/auth/devices');
    const text = await listRes.clone().text();
    expect(text).not.toMatch(/token|hash|secret/i);
    expect(await devices(app, b)).toEqual([expect.objectContaining({ id, current: true, label: 'Unknown device' })]);
    // The session is linked to the device.
    expect(await db.all('SELECT device_id FROM sessions WHERE device_id IS NOT NULL')).toEqual([{ device_id: id }]);
  });

  it('each sign-in from the device rotates its secret; the old secret works only within the 60 s grace, a later replay revokes the device', async () => {
    const { app, db, clock } = setup();
    const b = new Browser();
    await register(app, b);
    await login(app, b);
    const first = b.device!;
    clock.advance(MIN);
    await login(app, b);
    const second = b.device!;
    expect(second).not.toBe(first);
    expect(second.split('.')[0]).toBe(first.split('.')[0]); // same device, new secret
    // An attacker replays the old secret: within the grace period it is accepted for throttling but never rotated.
    const thief = new Browser('198.51.100.66');
    thief.cookies.set(DEVICE_COOKIE, first);
    clock.advance(MIN + 1); // the grace has passed
    const replay = await login(app, thief);
    expect(replay.status).toBe(200); // the password is right: a sign-in, but NOT as that trusted device
    expect(thief.device!.split('.')[0]).not.toBe(first.split('.')[0]); // it got a brand-new device instead
    const row = await db.first<{ revoked_reason: string }>('SELECT revoked_reason FROM trusted_devices WHERE id = ?', [first.split('.')[0]!]);
    expect(row!.revoked_reason).toBe('reuse_detected');
    expect((await b.call(app, 'GET', '/auth/me')).status).toBe(401); // the copied device's sessions were revoked too
    expect(await db.all("SELECT id FROM audit_logs WHERE event = 'auth.device_revoked'")).toHaveLength(1);
  });

  it('concurrent sign-ins from one device: exactly one rotation and one new device cookie, no revocation', async () => {
    const { app, db } = latencySetup();
    const b = new Browser();
    await register(app, b);
    await login(app, b);
    const cookie = b.device!;
    const browsers = [1, 2, 3].map(() => {
      const x = new Browser();
      x.cookies.set(DEVICE_COOKIE, cookie);
      return x;
    });
    const results = await Promise.all(browsers.map((x) => login(app, x)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const rotated = results.filter((r) => r.headers.getSetCookie().some((h) => h.startsWith(`${DEVICE_COOKIE}=`)));
    expect(rotated).toHaveLength(1);
    const row = await db.first<{ generation: number; revoked_at: string | null }>('SELECT generation, revoked_at FROM trusted_devices WHERE id = ?', [cookie.split('.')[0]!]);
    expect(row).toEqual({ generation: 2, revoked_at: null }); // issued at the first sign-in (1), then ONE of these (2)
  });

  it('forged or foreign device cookies are "no device" and never revoke anything', async () => {
    const { app, db } = setup();
    const b = new Browser();
    await register(app, b);
    await login(app, b);
    const [id] = b.device!.split('.');
    for (const forged of [`${id}.${'A'.repeat(43)}`, `00000000-0000-4000-8000-000000000000.${'B'.repeat(43)}`, `${id}`, 'garbage', `${id}.${'C'.repeat(43)}.x`]) {
      const x = new Browser('198.51.100.7');
      x.cookies.set(DEVICE_COOKIE, forged);
      const res = await login(app, x, 'wrong password');
      expect(res.status, forged).toBe(401);
    }
    expect(await db.first('SELECT revoked_at, fail_count FROM trusted_devices WHERE id = ?', [id!])).toEqual({ revoked_at: null, fail_count: 0 });
  });

  it('the owner\'s trusted device keeps signing in while the account bucket is exhausted by an attacker', async () => {
    const { app } = setup();
    const owner = new Browser('203.0.113.1');
    await register(app, owner);
    await login(app, owner);
    // An attacker exhausts the account bucket from many addresses.
    for (let i = 0; i < 6; i++) await login(app, new Browser(`192.0.2.${i}`), 'wrong');
    expect((await login(app, new Browser('192.0.2.99'))).status).toBe(429); // a NEW browser with the right password waits
    expect((await login(app, owner)).status).toBe(200); // the trusted device does not
  });

  it('failed sign-ins through a device use its own bucket and revoke it after the failure limit', async () => {
    const { app, db, clock, services } = setup();
    services.config.devices.autoRevokeFailures = 4; // 20 by default; scaled down for the test
    const owner = new Browser();
    await register(app, owner);
    await login(app, owner);
    const [id] = owner.device!.split('.');
    let failures = 0;
    for (let i = 0; i < 12 && failures < 4; i++) {
      const res = await login(app, owner, 'wrong');
      if (res.status === 401) failures++;
      clock.advance(16 * MIN); // past any device-bucket wait
    }
    const row = await db.first<{ revoked_reason: string }>('SELECT revoked_reason FROM trusted_devices WHERE id = ?', [id!]);
    expect(row!.revoked_reason).toBe('failures');
    expect((await login(app, owner)).status).toBe(200); // still possible with the password, as a NEW device
  });

  it('expired and long-unused devices are no longer trusted', async () => {
    const { app, db, clock } = setup();
    const owner = new Browser();
    await register(app, owner);
    await login(app, owner);
    const [id] = owner.device!.split('.');
    clock.advance(61 * DAY); // unused for longer than 60 days
    await login(app, owner);
    expect(owner.device!.split('.')[0]).not.toBe(id); // a new device was registered
    expect(await db.all('SELECT id FROM trusted_devices')).toHaveLength(2);
  });

  it('at most 20 active devices: the device unused for longest is revoked', async () => {
    const { app, db, clock, services } = setup();
    services.config.devices.maxActive = 3; // 20 by default
    await register(app, new Browser());
    const first = new Browser();
    await login(app, first);
    for (let i = 0; i < 3; i++) {
      clock.advance(MIN);
      await login(app, new Browser());
    }
    expect((await db.all('SELECT id FROM trusted_devices WHERE revoked_at IS NULL')).length).toBe(3);
    const oldest = await db.first<{ revoked_reason: string }>('SELECT revoked_reason FROM trusted_devices WHERE id = ?', [first.device!.split('.')[0]!]);
    expect(oldest!.revoked_reason).toBe('limit');
  });
});

describe('trusted devices: revocation and owner isolation', () => {
  async function twoDevices() {
    const ctx = setup();
    const a = new Browser('203.0.113.1');
    const b = new Browser('203.0.113.2');
    await register(ctx.app, a);
    await login(ctx.app, a);
    ctx.clock.advance(MIN);
    await login(ctx.app, b);
    const list = await devices(ctx.app, a);
    return { ...ctx, a, b, aId: list.find((d) => d.current)!.id, bId: list.find((d) => !d.current)!.id };
  }

  it('revoking another device needs a recent re-authentication, then ends that device\'s sessions immediately', async () => {
    const { app, clock, a, b, bId, db } = await twoDevices();
    clock.advance(30 * MIN);
    const stale = await a.call(app, 'DELETE', `/auth/devices/${bId}`);
    expect(stale.status).toBe(403);
    expect((await errorOf(stale)).code).toBe('reauth_required');
    await a.call(app, 'POST', '/auth/reauth', { password: PASSWORD });
    expect((await a.call(app, 'DELETE', `/auth/devices/${bId}`)).status).toBe(204);
    expect((await b.call(app, 'GET', '/auth/me')).status).toBe(401); // its session is gone
    expect((await a.call(app, 'GET', '/auth/me')).status).toBe(200);
    expect(await db.all('SELECT id FROM sessions WHERE device_id = ?', [bId])).toEqual([]);
    // Its cookie is no longer a trusted device: the next sign-in registers a new one.
    await login(app, b);
    expect(b.device!.split('.')[0]).not.toBe(bId);
  });

  it('revoking THIS device signs this browser out without a re-authentication and clears both cookies', async () => {
    const { app, clock, a, aId } = await twoDevices();
    clock.advance(30 * MIN);
    const res = await a.call(app, 'DELETE', `/auth/devices/${aId}`);
    expect(res.status).toBe(204);
    expect(a.session).toBeUndefined();
    expect(a.device).toBeUndefined();
  });

  it('another owner\'s device can never be listed or revoked (and the device id in a cookie proves nothing)', async () => {
    const { app, db, a, services, clock } = await twoDevices();
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'O', 'x')");
    await db.run("INSERT INTO trusted_devices (id, user_id, token_hash, key_version, label, created_at, last_used_at, expires_at) VALUES ('11111111-1111-4111-8111-111111111111', 'other', 'h', 'd1', 'Other', ?, ?, ?)", [clock.now().toISOString(), clock.now().toISOString(), new Date(clock.now().getTime() + DAY).toISOString()]);
    void services;
    expect((await devices(app, a)).map((d) => d.id)).not.toContain('11111111-1111-4111-8111-111111111111');
    await a.call(app, 'POST', '/auth/reauth', { password: PASSWORD });
    expect((await a.call(app, 'DELETE', '/auth/devices/11111111-1111-4111-8111-111111111111')).status).toBe(404);
    expect(await db.first("SELECT revoked_at FROM trusted_devices WHERE id = '11111111-1111-4111-8111-111111111111'")).toEqual({ revoked_at: null });
  });

  it('"other devices" revokes the other trusted devices; "everywhere" revokes all of them', async () => {
    const one = await twoDevices();
    await one.a.call(one.app, 'POST', '/auth/sessions/revoke-all', { includeCurrent: false });
    expect(await one.db.all('SELECT id, revoked_reason FROM trusted_devices ORDER BY created_at')).toEqual([
      { id: one.aId, revoked_reason: null },
      { id: one.bId, revoked_reason: 'sign_out' },
    ]);
    const two = await twoDevices();
    const res = await two.a.call(two.app, 'POST', '/auth/sessions/revoke-all', { includeCurrent: true });
    expect(res.status).toBe(200);
    expect(two.a.device).toBeUndefined();
    expect(await two.db.all('SELECT revoked_reason FROM trusted_devices')).toEqual([{ revoked_reason: 'sign_out' }, { revoked_reason: 'sign_out' }]);
  });

  it('a password change revokes every other trusted device, in the same batch, and keeps this one', async () => {
    const { app, db, a, aId, bId } = await twoDevices();
    expect((await a.call(app, 'POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(204);
    expect(await db.first('SELECT revoked_reason FROM trusted_devices WHERE id = ?', [aId])).toEqual({ revoked_reason: null });
    expect(await db.first('SELECT revoked_reason FROM trusted_devices WHERE id = ?', [bId])).toEqual({ revoked_reason: 'password_change' });
    expect((await a.call(app, 'GET', '/auth/me')).status).toBe(200);
  });
});

describe('recovery codes: generation and storage', () => {
  async function owner() {
    const ctx = setup();
    const b = new Browser();
    await register(ctx.app, b);
    return { ...ctx, b };
  }

  it('generates 10 codes of 100 bits once (no-store), stores only hashes, never logs them, and needs a recent re-authentication', async () => {
    const { app, db, b, clock, lines } = await owner();
    const res = await b.call(app, 'POST', '/auth/recovery-codes');
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { codes } = (await res.json()) as { codes: string[] };
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    const dump = JSON.stringify(await db.all('SELECT * FROM recovery_codes')) + lines.join('\n');
    for (const code of codes) {
      expect(dump).not.toContain(code);
      expect(dump).not.toContain(code.replace(/-/g, ''));
    }
    const hashes = (await db.all<{ code_hash: string }>('SELECT code_hash FROM recovery_codes')).map((r) => r.code_hash).sort();
    expect(hashes).toEqual((await Promise.all(codes.map((c) => hashCode(c.replace(/-/g, ''))))).sort());
    expect(await (await b.call(app, 'GET', '/auth/recovery-codes')).json()).toEqual({ generatedAt: clock.now().toISOString(), total: 10, remaining: 10 });
    clock.advance(11 * MIN);
    const stale = await b.call(app, 'POST', '/auth/recovery-codes');
    expect(stale.status).toBe(403);
    expect((await errorOf(stale)).code).toBe('reauth_required');
  });

  it('regenerating invalidates every previous code (one current batch, even under concurrent generation)', async () => {
    const { app, b, db } = latencyOwner(await (async () => latencySetup())());
    await register(app, b);
    const first = (await (await b.call(app, 'POST', '/auth/recovery-codes')).json()) as { codes: string[] };
    const results = await Promise.all([1, 2, 3].map(() => b.call(app, 'POST', '/auth/recovery-codes')));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await db.all('SELECT id FROM recovery_batches WHERE superseded_at IS NULL')).toHaveLength(1);
    const attempt = await new Browser('198.51.100.3').call(app, 'POST', '/auth/recover', { email: OWNER, code: first.codes[0], newPassword: NEW_PASSWORD });
    expect(attempt.status).toBe(401);
    expect((await errorOf(attempt)).code).toBe('invalid_recovery');
  });
});

function latencyOwner(ctx: ReturnType<typeof latencySetup>) {
  return { ...ctx, b: new Browser() };
}

describe('recovery codes: use', () => {
  async function withCodes() {
    const ctx = setup();
    const owner = new Browser('203.0.113.1');
    await register(ctx.app, owner);
    await login(ctx.app, owner);
    const other = new Browser('203.0.113.2');
    await login(ctx.app, other);
    const { codes } = (await (await owner.call(ctx.app, 'POST', '/auth/recovery-codes')).json()) as { codes: string[] };
    return { ...ctx, owner, other, codes };
  }

  it('a code resets the password, revokes every session and device, sets the notice, signs in fresh, and works once', async () => {
    const { app, db, owner, other, codes } = await withCodes();
    const lost = new Browser('198.51.100.20');
    const res = await lost.call(app, 'POST', '/auth/recover', { email: OWNER, code: codes[3]!.toLowerCase().replace(/-/g, ' '), newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { recoveryNoticeAt: string | null } };
    expect(body.user.recoveryNoticeAt).not.toBeNull();
    expect(lost.session).toBeDefined();
    expect(lost.device).toBeUndefined(); // recovery signs in, but does not make the browser a trusted device
    for (const b of [owner, other]) expect((await b.call(app, 'GET', '/auth/me')).status).toBe(401);
    expect(await db.all('SELECT revoked_reason FROM trusted_devices')).toEqual([{ revoked_reason: 'recovery' }, { revoked_reason: 'recovery' }]);
    expect((await login(app, new Browser('198.51.100.21'))).status).toBe(401);
    expect((await login(app, new Browser('198.51.100.22'), NEW_PASSWORD)).status).toBe(200);
    const again = await new Browser('198.51.100.23').call(app, 'POST', '/auth/recover', { email: OWNER, code: codes[3], newPassword: 'yet another passphrase' });
    expect(again.status).toBe(401); // single use
    expect(await (await lost.call(app, 'GET', '/auth/recovery-codes')).json()).toEqual(expect.objectContaining({ total: 10, remaining: 9 }));
    const audit = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.recovery_used'");
    expect(JSON.parse(audit!.metadata)).toEqual({ remainingCodes: 9 });
    // The notice persists across sign-ins until acknowledged.
    const me = (await (await lost.call(app, 'GET', '/auth/me')).json()) as { user: { recoveryNoticeAt: string | null } };
    expect(me.user.recoveryNoticeAt).not.toBeNull();
    expect((await lost.call(app, 'POST', '/auth/recovery-notice/acknowledge')).status).toBe(204);
    expect(((await (await lost.call(app, 'GET', '/auth/me')).json()) as { user: { recoveryNoticeAt: string | null } }).user.recoveryNoticeAt).toBeNull();
  });

  it('concurrent attempts with the same code: exactly one succeeds; the password is the winner\'s; one audit entry', async () => {
    const ctx = latencySetup();
    const owner = new Browser();
    await register(ctx.app, owner);
    const { codes } = (await (await owner.call(ctx.app, 'POST', '/auth/recovery-codes')).json()) as { codes: string[] };
    const passwords = ['first new passphrase', 'second new passphrase', 'third new passphrase', 'fourth new passphrase'];
    const results = await Promise.all(passwords.map((newPassword, i) => new Browser(`198.51.100.${30 + i}`).call(ctx.app, 'POST', '/auth/recover', { email: OWNER, code: codes[0], newPassword })));
    const winners = results.map((r, i) => (r.status === 200 ? i : -1)).filter((i) => i >= 0);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(3);
    expect(await ctx.db.all("SELECT id FROM audit_logs WHERE event = 'auth.recovery_used'")).toHaveLength(1);
    for (const [i, pw] of passwords.entries()) {
      expect((await login(ctx.app, new Browser(`198.51.100.${40 + i}`), pw)).status, pw).toBe(i === winners[0] ? 200 : 401);
    }
  });

  it('every failure is the same generic 401, for a wrong code, an unknown email, a malformed code and a used code', async () => {
    const { app, codes } = await withCodes();
    const messages = new Set<string>();
    for (const [email, code] of [[OWNER, '00000-00000-00000-00000'], ['ghost@example.test', codes[0]!], [OWNER, 'not a code'], [OWNER, codes[0]!.slice(0, 10)]] as const) {
      const res = await new Browser('198.51.100.50').call(app, 'POST', '/auth/recover', { email, code, newPassword: NEW_PASSWORD });
      expect(res.status, `${email} ${code}`).toBe(401);
      const e = await errorOf(res);
      expect(e.code).toBe('invalid_recovery');
      messages.add(e.message);
    }
    expect(messages.size).toBe(1);
  });

  it('recovery attempts are throttled per account (3 free per hour, then escalating), however the address or email case changes', async () => {
    const { app } = await withCodes();
    // Same semantics as every bucket since F2.1: the free attempts, then the one that sets the first wait.
    for (let i = 0; i < 4; i++) {
      expect((await new Browser(`10.9.0.${i}`).call(app, 'POST', '/auth/recover', { email: OWNER, code: '00000-00000-00000-0000' + i, newPassword: NEW_PASSWORD })).status).toBe(401);
    }
    const held = await new Browser('10.9.0.99').call(app, 'POST', '/auth/recover', { email: OWNER.toUpperCase(), code: '00000-00000-00000-00009', newPassword: NEW_PASSWORD });
    expect(held.status).toBe(429);
    expect((await errorOf(held)).code).toBe('too_many_attempts');
  });

  it('acknowledging the notice and reading the status need the owner\'s session', async () => {
    const { app } = await withCodes();
    const anon = new Browser('10.10.0.1');
    expect((await anon.call(app, 'GET', '/auth/recovery-codes')).status).toBe(401);
    expect((await anon.call(app, 'POST', '/auth/recovery-codes')).status).toBe(401);
    expect((await anon.call(app, 'POST', '/auth/recovery-notice/acknowledge')).status).toBe(401);
  });
});

describe('aggregate throttle cap (F2.3)', () => {
  it('rotating emails and addresses cannot exceed the threshold plus one attempt per aggregate slot', async () => {
    const { app, clock, services } = setup();
    await register(app, new Browser());
    services.config.authThrottle.global.threshold = 5; // 300 by default
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) statuses.push((await login(app, new Browser(`10.20.${i}.1`), 'wrong', `bot${i}@example.test`)).status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(6); // 5 below the threshold + 1 aggregate slot
    expect(statuses.slice(6).every((s) => s === 429)).toBe(true);
    // One more slot per aggregate interval (1 s), whichever address or email asks.
    clock.advance(1_000);
    const next = await Promise.all([0, 1, 2].map((i) => login(app, new Browser(`10.30.${i}.1`), 'wrong', `late${i}@example.test`)));
    expect(next.filter((r) => r.status === 401)).toHaveLength(1);
  });

  it('a fully parallel burst past the threshold takes exactly one slot (atomic compare-and-swap on the global row)', async () => {
    const { app, services } = latencySetup();
    await register(app, new Browser());
    services.config.authThrottle.global.threshold = 3;
    for (let i = 0; i < 3; i++) await login(app, new Browser(`10.40.${i}.1`), 'wrong', `warm${i}@example.test`);
    const burst = await Promise.all(Array.from({ length: 25 }, (_, i) => login(app, new Browser(`10.50.${i}.1`), 'wrong', `burst${i}@example.test`)));
    expect(burst.filter((r) => r.status === 401)).toHaveLength(1);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(24);
  });

  it('the owner\'s trusted device is never held back by the cap; a new browser is', async () => {
    const { app, services } = setup();
    const owner = new Browser('203.0.113.1');
    await register(app, owner);
    await login(app, owner);
    services.config.authThrottle.global.threshold = 3;
    for (let i = 0; i < 6; i++) await login(app, new Browser(`10.60.${i}.1`), 'wrong', `flood${i}@example.test`);
    expect((await login(app, new Browser('10.70.0.1'))).status).toBe(429); // right password, unknown browser
    expect((await login(app, owner)).status).toBe(200); // the trusted device
  });

  it('storage stays bounded: one global row, and the owner\'s recovery bucket is protected from cap eviction', async () => {
    const { app, db, services } = setup();
    await register(app, new Browser());
    services.config.authThrottle.maxRows = 8;
    services.config.authThrottle.cleanupEvery = 1;
    await new Browser('10.80.0.1').call(app, 'POST', '/auth/recover', { email: OWNER, code: '00000-00000-00000-00000', newPassword: NEW_PASSWORD });
    const ownerRows = (await db.all<{ key_hash: string }>("SELECT key_hash FROM auth_throttle WHERE kind = 'account'")).map((r) => r.key_hash);
    for (let i = 0; i < 20; i++) await login(app, new Browser(`10.81.${i}.1`), 'wrong', `spam${i}@example.test`);
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM auth_throttle'))!.n).toBeLessThanOrEqual(8 + 2);
    expect(await db.all("SELECT key_hash FROM auth_throttle WHERE kind = 'global'")).toHaveLength(1);
    const left = (await db.all<{ key_hash: string }>("SELECT key_hash FROM auth_throttle WHERE kind = 'account'")).map((r) => r.key_hash);
    for (const h of ownerRows) expect(left).toContain(h); // the owner's account and recovery buckets survived
  });
});

describe('existing behaviour stays intact', () => {
  it('sign-in, session cookie, CSRF and re-authentication behave as before alongside the device cookie', async () => {
    const { app } = setup();
    const b = new Browser();
    await register(app, b);
    const res = await login(app, b);
    expect(res.headers.getSetCookie().filter((h) => h.startsWith(`${SESSION_COOKIE}=`))).toHaveLength(1);
    const bare = await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...b.header() }, body: JSON.stringify({ email: OWNER, password: PASSWORD }) });
    expect(bare.status).toBe(403); // CSRF still first, device cookie or not
    expect((await b.call(app, 'POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await b.call(app, 'GET', '/auth/me')).status).toBe(200);
  });
});
