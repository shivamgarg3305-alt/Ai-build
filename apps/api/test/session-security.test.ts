import { errorResponseSchema, sessionsResponseSchema, SESSION_COOKIE } from '@assistant/shared';
import { describe, expect, it, vi } from 'vitest';
import { deviceLabel } from '../src/auth/sessions';
import { readSessionToken } from '../src/auth/cookie';
import { createLogger } from '../src/logger';
import {
  APP_ORIGIN,
  BOOTSTRAP,
  CSRF_HEADERS,
  PASSWORD,
  client,
  createTestApp,
  postJson,
  sessionCookieHeader,
  sessionTokenOf,
} from './helpers';

// F2.2 session and browser-boundary acceptance tests: cookie attributes, CSRF, idle and absolute expiry (simulated
// time), rotation, re-authentication, and device/session visibility and revocation. Real routes, real SQLite, real
// WebCrypto at the approved 600,000-iteration policy.
vi.setConfig({ testTimeout: 30_000 });

const OWNER = 'owner@example.test';
const START = Date.parse('2026-12-01T00:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CHROME_LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0';

function setup(env: Record<string, string> = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => void lines.push(line) });
  const ctx = createTestApp({ env, overrides: { now: clock.now, logger } });
  return { ...ctx, clock, lines };
}
type App = ReturnType<typeof setup>['app'];

const registerRes = (app: App, headers: Record<string, string> = {}) =>
  app.request(postJson('/api/v1/auth/register', { email: OWNER, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP }, headers));
const loginRes = (app: App, headers: Record<string, string> = {}, password = PASSWORD) =>
  app.request(postJson('/api/v1/auth/login', { email: OWNER, password }, headers));
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const me = (app: App, token: string) => client(app, token)('GET', '/auth/me');

/** Parses one Set-Cookie header into its name, value and attributes (lower-cased attribute names). */
function parseSetCookie(header: string) {
  const [pair, ...attrs] = header.split(';').map((p) => p.trim());
  const at = pair!.indexOf('=');
  const attributes = new Map<string, string>();
  for (const a of attrs) {
    const eq = a.indexOf('=');
    attributes.set((eq < 0 ? a : a.slice(0, eq)).toLowerCase(), eq < 0 ? '' : a.slice(eq + 1));
  }
  return { name: pair!.slice(0, at), value: pair!.slice(at + 1), attributes };
}

describe('session cookie (F2.2)', () => {
  it('is issued with exactly the approved attributes on registration and sign-in, and the body carries no token', async () => {
    const { app } = setup();
    for (const [label, res] of [['register', await registerRes(app)], ['login', await loginRes(app)]] as const) {
      expect(res.status).toBeLessThan(300);
      // Registration sets the session cookie only; a sign-in also registers the browser as a trusted device (F2.3),
      // whose cookie has the same attributes (checked in f23-devices-recovery.test.ts).
      const all = res.headers.getSetCookie().map((h) => parseSetCookie(h).name).sort();
      expect(all, label).toEqual(label === 'register' ? ['__Host-pappu_session'] : ['__Host-pappu_device', '__Host-pappu_session']);
      const cookies = res.headers.getSetCookie().filter((h) => h.startsWith('__Host-pappu_session='));
      const c = parseSetCookie(cookies[0]!);
      expect(c.name).toBe('__Host-pappu_session');
      expect(c.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect([...c.attributes.keys()].sort()).toEqual(['httponly', 'max-age', 'path', 'samesite', 'secure']);
      expect(c.attributes.get('path')).toBe('/');
      expect(c.attributes.get('samesite')).toBe('Strict');
      expect(c.attributes.has('domain')).toBe(false); // __Host-: host-only, never shared with subdomains
      expect(c.attributes.get('max-age')).toBe(String(30 * 24 * 60 * 60)); // the absolute lifetime
      expect(await res.clone().text()).not.toContain(c.value);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('logout revokes the session and deletes the cookie in the browser', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    const out = await client(app, token)('POST', '/auth/logout');
    expect(out.status).toBe(204);
    const cleared = parseSetCookie(out.headers.getSetCookie()[0]!);
    expect(cleared).toMatchObject({ name: SESSION_COOKIE, value: '' });
    expect(cleared.attributes.get('max-age')).toBe('0');
    expect((await me(app, token)).status).toBe(401);
  });

  it('answers a dead or unknown cookie with a plain 401 and NO Set-Cookie (R1: a refusal never deletes cookies)', async () => {
    const { app } = setup();
    for (const token of ['A'.repeat(43), 'not-a-token']) {
      const res = await app.request('/api/v1/auth/me', { headers: sessionCookieHeader(token) });
      expect(res.status).toBe(401);
      expect((await errorOf(res)).code).toBe('invalid_session');
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it('treats an ambiguous Cookie header (the session name twice) as no session at all', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    expect(readSessionToken(`${SESSION_COOKIE}=${token}`)).toBe(token);
    expect(readSessionToken(`a=1; ${SESSION_COOKIE}=${token}; b=2`)).toBe(token);
    expect(readSessionToken(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`)).toBeNull();
    expect(readSessionToken(`x${SESSION_COOKIE}=${token}`)).toBeNull();
    expect(readSessionToken(`pappu_session=${token}`)).toBeNull();
    const twice = await app.request('/api/v1/auth/me', { headers: { cookie: `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${'B'.repeat(43)}` } });
    expect(twice.status).toBe(401);
  });
});

describe('CSRF protection: Origin plus X-PAPPU-Request on every state-changing request', () => {
  const STATE_CHANGING: [string, string, unknown][] = [
    ['POST', '/auth/register', { email: OWNER, displayName: 'O', password: PASSWORD, bootstrapToken: BOOTSTRAP }],
    ['POST', '/auth/login', { email: OWNER, password: PASSWORD }],
    ['POST', '/auth/logout', {}],
    ['POST', '/auth/reauth', { password: PASSWORD }],
    ['POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' }],
    ['POST', '/auth/sessions/revoke-all', { includeCurrent: true }],
    ['DELETE', '/auth/sessions/some-id', undefined],
    ['PUT', '/assistant/personality', { proactivity: 'active' }],
    ['POST', '/assistant/preferences', { text: 'Be brief.' }],
    ['DELETE', '/assistant/preferences/some-id', undefined],
    ['POST', '/assistant/instructions/preview', {}],
    ['POST', '/assistant/respond', { messages: [{ role: 'user', content: 'hi' }] }],
  ];
  const BAD: [string, Record<string, string>][] = [
    ['no Origin, no header', {}],
    ['header but no Origin', { 'x-pappu-request': '1' }],
    ['Origin but no header', { origin: APP_ORIGIN }],
    ['foreign Origin', { origin: 'https://evil.test', 'x-pappu-request': '1' }],
    ['Origin "null"', { origin: 'null', 'x-pappu-request': '1' }],
    ['Origin with a trailing slash', { origin: `${APP_ORIGIN}/`, 'x-pappu-request': '1' }],
    ['Origin as a prefix of another host', { origin: `${APP_ORIGIN}.evil.test`, 'x-pappu-request': '1' }],
    ['other scheme', { origin: APP_ORIGIN.replace('http:', 'https:'), 'x-pappu-request': '1' }],
    ['other port', { origin: 'http://localhost:5174', 'x-pappu-request': '1' }],
    ['header with the wrong value', { origin: APP_ORIGIN, 'x-pappu-request': 'true' }],
    ['header empty', { origin: APP_ORIGIN, 'x-pappu-request': '' }],
  ];

  it('refuses every state-changing route, signed in or not, for each missing or wrong part, identically', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    const refusals = new Set<string>();
    for (const [method, path, body] of STATE_CHANGING) {
      for (const [label, headers] of BAD) {
        for (const auth of [{}, sessionCookieHeader(token)]) {
          const res = await app.request(`/api/v1${path}`, {
            method,
            headers: { 'content-type': 'application/json', ...auth, ...headers },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          expect(res.status, `${method} ${path}: ${label}`).toBe(403);
          const error = await errorOf(res);
          expect(error.code, `${method} ${path}: ${label}`).toBe('csrf_rejected');
          refusals.add(error.message);
        }
      }
    }
    expect(refusals.size).toBe(1);
    // Nothing happened: the session is still valid and no preference was stored.
    expect((await me(app, token)).status).toBe(200);
    expect(await (await client(app, token)('GET', '/assistant/preferences')).json()).toEqual({ preferences: [] });
  });

  it('accepts the exact Origin with the header (the request reaches the route)', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    const res = await app.request('/api/v1/assistant/preferences', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...sessionCookieHeader(token), ...CSRF_HEADERS },
      body: JSON.stringify({ text: 'Be brief.' }),
    });
    expect(res.status).toBe(201);
  });

  it('does not check safe methods (they change nothing)', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    expect((await app.request('/api/v1/auth/me', { headers: { ...sessionCookieHeader(token), origin: 'https://evil.test' } })).status).toBe(200);
    expect((await app.request('/api/v1/health')).status).toBe(200);
  });

  it('runs before any password work or throttle accounting', async () => {
    const { app, db } = setup();
    await registerRes(app);
    for (let i = 0; i < 3; i++) expect((await loginRes(app, {}, 'wrong guess')).status).toBe(401);
    // Those 3 carried the CSRF headers (postJson default). These 30 do not, and are refused before admission, so they
    // neither cost PBKDF2 work nor consume (or create) any throttle budget:
    for (let i = 0; i < 30; i++) {
      const res = await app.request(postJson('/api/v1/auth/login', { email: OWNER, password: 'x' }, { 'x-test-ip': '192.0.2.9' }, { csrf: false }));
      expect(res.status).toBe(403);
    }
    expect(await db.all("SELECT kind FROM auth_throttle WHERE kind = 'ip'")).toHaveLength(1); // only the real address
    const ok = await loginRes(app);
    expect(ok.status).toBe(200); // 30 refused requests did not push the account into a wait
    const audit = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.login'");
    expect(JSON.parse(audit!.metadata)).toEqual({ priorFailures: 3, rotated: false, trustedDevice: false });
  });
});

describe('session lifecycle: 7-day idle timeout and 30-day absolute lifetime (simulated time)', () => {
  it('signs out after 7 days without use, and any use resets the idle clock', async () => {
    const { app, clock, db } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    clock.advance(6 * DAY);
    expect((await me(app, token)).status).toBe(200); // used on day 6
    clock.advance(7 * DAY - MIN);
    expect((await me(app, token)).status).toBe(200); // 6 days 23 h 59 min after the last use
    clock.advance(7 * DAY);
    expect((await me(app, token)).status).toBe(401); // exactly 7 days idle
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(0); // deleted, not just refused
  });

  it('ends at the absolute lifetime even when used every day', async () => {
    const { app, clock } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    for (let day = 1; day < 30; day++) {
      clock.advance(DAY);
      expect((await me(app, token)).status, `day ${day}`).toBe(200);
    }
    clock.advance(DAY - MIN);
    expect((await me(app, token)).status).toBe(200);
    clock.advance(MIN);
    expect((await me(app, token)).status).toBe(401); // 30 days after sign-in
  });

  it('honours a shorter configured absolute lifetime', async () => {
    const { app, clock } = setup({ SESSION_TTL_HOURS: '2' });
    const res = await registerRes(app);
    expect(parseSetCookie(res.headers.getSetCookie()[0]!).attributes.get('max-age')).toBe('7200');
    const token = sessionTokenOf(res)!;
    clock.advance(2 * 60 * MIN - 1);
    expect((await me(app, token)).status).toBe(200);
    clock.advance(1);
    expect((await me(app, token)).status).toBe(401);
  });

  it('writes last_seen_at at most once a minute per session', async () => {
    const { app, clock, db } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    const seen = async () => (await db.first<{ last_seen_at: string }>('SELECT last_seen_at FROM sessions'))!.last_seen_at;
    const first = await seen();
    clock.advance(30_000);
    await me(app, token);
    expect(await seen()).toBe(first);
    clock.advance(30_000);
    await me(app, token);
    expect(await seen()).toBe(new Date(START + MIN).toISOString());
  });
});

describe('rotation on sign-in, re-authentication and password change', () => {
  it('replaces a session the browser already carried when signing in again (no fixation)', async () => {
    const { app, db } = setup();
    const old = sessionTokenOf(await registerRes(app))!;
    const oldId = (await db.first<{ id: string }>('SELECT id FROM sessions'))!.id;
    const res = await loginRes(app, sessionCookieHeader(old));
    const fresh = sessionTokenOf(res)!;
    expect(fresh).not.toBe(old);
    expect((await me(app, old)).status).toBe(401);
    expect((await me(app, fresh)).status).toBe(200);
    expect(await db.all('SELECT rotated_from FROM sessions')).toEqual([{ rotated_from: oldId }]);
  });

  it('re-authentication proves the password, rotates the token, refreshes auth_time, and keeps the absolute expiry', async () => {
    const { app, clock, db } = setup();
    const token = sessionTokenOf(await registerRes(app, { 'user-agent': FIREFOX_ANDROID }))!;
    const before = (await db.first<{ id: string; expires_at: string }>('SELECT id, expires_at FROM sessions'))!;
    clock.advance(60 * MIN);
    const wrong = await client(app, token)('POST', '/auth/reauth', { password: 'not the password' });
    expect(wrong.status).toBe(401);
    expect((await errorOf(wrong)).code).toBe('invalid_credentials');
    expect(wrong.headers.getSetCookie()).toEqual([]);
    const ok = await client(app, token)('POST', '/auth/reauth', { password: PASSWORD });
    expect(ok.status).toBe(204);
    const rotated = sessionTokenOf(ok)!;
    expect(rotated).not.toBe(token);
    expect((await me(app, token)).status).toBe(401);
    expect((await me(app, rotated)).status).toBe(200);
    const after = (await db.first<{ expires_at: string; auth_time: string; rotated_from: string; device_label: string }>('SELECT expires_at, auth_time, rotated_from, device_label FROM sessions'))!;
    expect(after).toEqual({ expires_at: before.expires_at, auth_time: clock.now().toISOString(), rotated_from: before.id, device_label: 'Firefox on Android' });
    // The cookie's Max-Age is the REMAINING absolute lifetime, not a fresh 30 days.
    expect(parseSetCookie(ok.headers.getSetCookie()[0]!).attributes.get('max-age')).toBe(String((30 * DAY - 60 * MIN) / 1000));
    const audit = await db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event = 'auth.reauthenticated'");
    expect(audit).toHaveLength(1);
  });

  it('re-authentication is throttled like sign-in (wrong passwords count; the generic 429)', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    for (let i = 0; i < 6; i++) expect((await client(app, token)('POST', '/auth/reauth', { password: `guess ${i}` })).status).toBe(401);
    const res = await client(app, token)('POST', '/auth/reauth', { password: PASSWORD });
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe('too_many_attempts');
  });

  it('re-authentication needs an owner session', async () => {
    const { app } = setup();
    expect((await app.request(postJson('/api/v1/auth/reauth', { password: PASSWORD }))).status).toBe(401);
  });
});

describe('re-authentication boundary: sensitive operations need a password proof within 10 minutes', () => {
  // Operations that affect OTHER sessions. (Password change is not here: it verifies the current password itself.)
  const SENSITIVE: [string, string, unknown][] = [
    ['POST', '/auth/sessions/revoke-all', { includeCurrent: false }],
    ['POST', '/auth/sessions/revoke-all', { includeCurrent: true }],
    ['DELETE', '/auth/sessions/unknown-session-id', undefined],
  ];

  it('refuses each sensitive operation once auth_time is 10 minutes old, and allows it again after re-authentication', async () => {
    for (const [method, path, body] of SENSITIVE) {
      const { app, clock } = setup();
      const token = sessionTokenOf(await registerRes(app))!;
      clock.advance(10 * MIN);
      const stale = await client(app, token)(method, path, body);
      expect(stale.status, path).toBe(403);
      const error = await errorOf(stale);
      expect(error).toMatchObject({ code: 'reauth_required', details: { maxAgeSeconds: 600 } });
      const fresh = sessionTokenOf(await client(app, token)('POST', '/auth/reauth', { password: PASSWORD }))!;
      const allowed = await client(app, fresh)(method, path, body);
      expect([204, 200, 404], path).toContain(allowed.status); // reached the route (404: the unknown session id)
    }
  });

  it('allows a sensitive operation just inside the window', async () => {
    const { app, clock } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    clock.advance(10 * MIN - 1);
    expect((await client(app, token)('POST', '/auth/sessions/revoke-all', { includeCurrent: false })).status).toBe(200);
  });

  it('never treats a future or missing auth_time as recent', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await registerRes(app))!;
    for (const value of [new Date(START + DAY).toISOString(), null, 'garbage']) {
      await db.run('UPDATE sessions SET auth_time = ?', [value]);
      const res = await client(app, token)('POST', '/auth/sessions/revoke-all', { includeCurrent: false });
      expect(res.status, String(value)).toBe(403);
      expect((await errorOf(res)).code).toBe('reauth_required');
    }
  });

  it('a recent session of any account other than the owner is refused (owner binding first)', async () => {
    const { app, db, services, clock } = setup();
    await registerRes(app);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('intruder', 'intruder@example.test', 'I', 'x')");
    const { createSession } = await import('../src/auth/sessions');
    const { token } = await createSession(db, services.config.sessionKeys, 'intruder', services.config.session, clock.now(), { deviceLabel: 'Test' });
    for (const [method, path, body] of [
      ...SENSITIVE,
      ['GET', '/auth/sessions', undefined] as [string, string, unknown],
      ['POST', '/auth/reauth', { password: 'x' }] as [string, string, unknown],
      ['POST', '/auth/password', { currentPassword: 'x', newPassword: 'another long passphrase' }] as [string, string, unknown],
      ['GET', '/health/details', undefined] as [string, string, unknown],
    ]) {
      const res = await client(app, token)(method, path, body);
      expect(res.status, path).toBe(403);
      expect((await errorOf(res)).code, path).toBe('owner_required');
    }
  });
});

describe('device and session visibility, and revocation', () => {
  async function threeDevices() {
    const ctx = setup();
    const current = sessionTokenOf(await registerRes(ctx.app, { 'user-agent': CHROME_LINUX }))!;
    ctx.clock.advance(MIN);
    const phone = sessionTokenOf(await loginRes(ctx.app, { 'user-agent': FIREFOX_ANDROID }))!;
    ctx.clock.advance(MIN);
    const other = sessionTokenOf(await loginRes(ctx.app, { 'user-agent': 'curl/8.0' }))!;
    return { ...ctx, current, phone, other };
  }
  const list = async (app: App, token: string) => sessionsResponseSchema.parse(await (await client(app, token)('GET', '/auth/sessions')).json()).sessions;

  it('lists the owner\'s active sessions, current first, with coarse labels and no secrets', async () => {
    const { app, current, db } = await threeDevices();
    const res = await client(app, current)('GET', '/auth/sessions');
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    const sessions = await list(app, current);
    expect(sessions.map((s) => [s.deviceLabel, s.current])).toEqual([
      ['Chrome on Linux', true],
      ['Unknown device', false],
      ['Firefox on Android', false],
    ]);
    const hashes = await db.all<{ token_hash: string }>('SELECT token_hash FROM sessions');
    for (const { token_hash } of hashes) expect(text).not.toContain(token_hash);
    expect(text).not.toMatch(/token|hash|user_agent|Mozilla/i);
  });

  it('does not list expired or idle sessions', async () => {
    const { app, clock, current, db } = await threeDevices();
    await db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE device_label = 'Unknown device'");
    await db.run('UPDATE sessions SET last_seen_at = ? WHERE device_label = ?', [new Date(clock.now().getTime() - 8 * DAY).toISOString(), 'Firefox on Android']);
    expect((await list(app, current)).map((s) => s.deviceLabel)).toEqual(['Chrome on Linux']);
  });

  it('revokes one other session immediately; an unknown id is 404 and changes nothing', async () => {
    const { app, current, phone, other, db } = await threeDevices();
    const phoneId = (await list(app, current)).find((s) => s.deviceLabel === 'Firefox on Android')!.id;
    expect((await client(app, current)('DELETE', `/auth/sessions/${phoneId}`)).status).toBe(204);
    expect((await me(app, phone)).status).toBe(401);
    expect((await me(app, other)).status).toBe(200);
    expect((await me(app, current)).status).toBe(200);
    expect((await client(app, current)('DELETE', '/auth/sessions/not-a-session')).status).toBe(404);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(2);
    const audit = await db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.session_revoked'");
    expect(JSON.parse(audit!.metadata)).toEqual({ current: false });
  });

  it('revoking the current session signs this browser out and deletes the cookie', async () => {
    const { app, current } = await threeDevices();
    const id = (await list(app, current)).find((s) => s.current)!.id;
    const res = await client(app, current)('DELETE', `/auth/sessions/${id}`);
    expect(res.status).toBe(204);
    expect(parseSetCookie(res.headers.getSetCookie()[0]!).attributes.get('max-age')).toBe('0');
    expect((await me(app, current)).status).toBe(401);
  });

  it('never revokes or lists another account\'s session', async () => {
    const { app, current, db, services, clock } = await threeDevices();
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('someone', 'someone@example.test', 'S', 'x')");
    const { createSession } = await import('../src/auth/sessions');
    const foreign = await createSession(db, services.config.sessionKeys, 'someone', services.config.session, clock.now(), { deviceLabel: 'Foreign' });
    expect((await list(app, current)).map((s) => s.id)).not.toContain(foreign.sessionId);
    expect((await client(app, current)('DELETE', `/auth/sessions/${foreign.sessionId}`)).status).toBe(404);
    expect((await me(app, foreign.token)).status).toBe(200);
  });

  it('signs out every other device, or every device including this one', async () => {
    const a = await threeDevices();
    const others = await client(a.app, a.current)('POST', '/auth/sessions/revoke-all', { includeCurrent: false });
    expect(await others.json()).toEqual({ revoked: 2 });
    expect(others.headers.getSetCookie()).toEqual([]);
    expect((await me(a.app, a.phone)).status).toBe(401);
    expect((await me(a.app, a.other)).status).toBe(401);
    expect((await me(a.app, a.current)).status).toBe(200);

    const b = await threeDevices();
    const all = await client(b.app, b.current)('POST', '/auth/sessions/revoke-all', { includeCurrent: true });
    expect(await all.json()).toEqual({ revoked: 3 });
    expect(parseSetCookie(all.headers.getSetCookie()[0]!).attributes.get('max-age')).toBe('0');
    for (const t of [b.current, b.phone, b.other]) expect((await me(b.app, t)).status).toBe(401);
    const audit = await b.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'auth.sessions_revoked'");
    expect(JSON.parse(audit!.metadata)).toEqual({ revoked: 3, includeCurrent: true, devicesRevoked: 2 }); // F2.3: the 2 signed-in browsers' devices
  });

  it('validates the revoke-all body', async () => {
    const { app, current } = await threeDevices();
    expect((await client(app, current)('POST', '/auth/sessions/revoke-all', {})).status).toBe(400);
    expect((await client(app, current)('POST', '/auth/sessions/revoke-all', { includeCurrent: 'yes' })).status).toBe(400);
  });
});

describe('device labels', () => {
  it('are coarse, derived from the User-Agent, and never the raw string', () => {
    expect(deviceLabel(CHROME_LINUX)).toBe('Chrome on Linux');
    expect(deviceLabel(FIREFOX_ANDROID)).toBe('Firefox on Android');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toBe('Edge on Windows');
    expect(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15')).toBe('Safari on macOS');
    expect(deviceLabel('curl/8.0')).toBe('Unknown device');
    expect(deviceLabel(undefined)).toBe('Unknown device');
  });
});
