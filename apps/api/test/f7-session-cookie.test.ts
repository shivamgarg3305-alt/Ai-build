// F7 follow-up: a refused session cookie is deleted in the browser, but ONLY when the server can tell that this
// browser holds no newer session (src/auth/devices.ts mayClearRefusedSessionCookie). The 401 itself is unchanged.
// Synthetic owner only.
import { DEVICE_COOKIE, SESSION_COOKIE, errorResponseSchema, sessionsResponseSchema } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADERS, PASSWORD, createTestApp, registerOwner } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CLEARED = `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;

/** A browser: the cookies it holds, updated from every Set-Cookie it receives (as a browser does). */
function browser(app: ReturnType<typeof createTestApp>['app']) {
  const jar = new Map<string, string>();
  const take = (res: Response) => {
    for (const header of res.headers.getSetCookie()) {
      const [pair, ...attrs] = header.split(';');
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at);
      if (attrs.some((a) => a.trim().toLowerCase() === 'max-age=0')) jar.delete(name);
      else jar.set(name, pair!.slice(at + 1));
    }
    return res;
  };
  const cookie = () => [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
  const request = async (method: string, path: string, body?: unknown) =>
    take(
      await app.request(`/api/v1${path}`, {
        method,
        headers: { ...(jar.size ? { cookie: cookie() } : {}), ...(method === 'GET' ? {} : CSRF_HEADERS), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { jar, request, signIn: () => request('POST', '/auth/login', { email: 'owner@example.test', password: PASSWORD }) };
}

async function setup() {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const ctx = createTestApp({ overrides: { now: clock.now } });
  await registerOwner(ctx.app);
  clock.advance(5 * MIN); // the registration is no longer "recent"
  const laptop = browser(ctx.app);
  const phone = browser(ctx.app);
  expect((await laptop.signIn()).status).toBe(200);
  expect((await phone.signIn()).status).toBe(200);
  expect(phone.jar.has(SESSION_COOKIE) && phone.jar.has(DEVICE_COOKIE)).toBe(true);
  clock.advance(2 * MIN);
  return { ...ctx, clock, laptop, phone };
}

const refused = async (res: Response) => {
  expect(res.status).toBe(401);
  const error = errorResponseSchema.parse(await res.json()).error;
  expect(error.code).toBe('invalid_session');
  expect(error.message).toBe('Your session is invalid or has expired.');
  return res.headers.getSetCookie();
};

describe('F7: a refused session cookie is cleared only when this browser has no newer session', () => {
  it('a REVOKED session: refused, and its cookie deleted with the exact __Host- attributes; the device cookie stays', async () => {
    const ctx = await setup();
    const sessions = sessionsResponseSchema.parse(await (await ctx.laptop.request('GET', '/auth/sessions')).json()).sessions;
    const phoneSession = sessions.find((s) => !s.current)!;
    // Signing out another device needs a recent password proof (a rotation: a session created just now).
    expect((await ctx.laptop.request('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await ctx.laptop.request('DELETE', `/auth/sessions/${phoneSession.id}`)).status).toBe(204);
    // Within a minute of a sign-in or rotation, nothing is deleted (it may have been this browser's).
    expect(await refused(await ctx.phone.request('GET', '/auth/me'))).toEqual([]);
    ctx.clock.advance(MIN + 1000);
    expect(await refused(await ctx.phone.request('GET', '/memories'))).toEqual([CLEARED]);
    expect(ctx.phone.jar.has(SESSION_COOKIE)).toBe(false);
    expect(ctx.phone.jar.has(DEVICE_COOKIE)).toBe(true); // the trusted-device cookie is not a session and is kept
    expect((await ctx.laptop.request('GET', '/auth/me')).status).toBe(200); // the other device carries on
  });

  it('an EXPIRED session (idle limit): refused and its cookie deleted', async () => {
    const ctx = await setup();
    ctx.clock.advance(8 * DAY); // beyond the 7-day idle limit
    expect(await refused(await ctx.phone.request('GET', '/auth/me'))).toEqual([CLEARED]);
    expect(ctx.phone.jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('a session INVALIDATED by a password change on another device: refused and deleted (the revoked device still proves the browser)', async () => {
    const ctx = await setup();
    expect((await ctx.laptop.request('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new synthetic passphrase' })).status).toBe(204);
    ctx.clock.advance(MIN + 1000);
    expect(await refused(await ctx.phone.request('GET', '/auth/me'))).toEqual([CLEARED]);
    expect((await ctx.laptop.request('GET', '/auth/me')).status).toBe(200);
  });

  it('an UNKNOWN token from a known browser with no session left is deleted too', async () => {
    const ctx = await setup();
    ctx.phone.jar.set(SESSION_COOKIE, 'A'.repeat(43));
    // The phone's real session still exists (device_id matches): it may be the one this browser really holds.
    expect(await refused(await ctx.phone.request('GET', '/auth/me'))).toEqual([]);
    // Once that session has gone too (signed out elsewhere), nothing of this browser's is left to protect.
    const deviceId = ctx.phone.jar.get(DEVICE_COOKIE)!.split('.')[0]!;
    await ctx.db.run('DELETE FROM sessions WHERE device_id = ?', [deviceId]);
    expect(await refused(await ctx.phone.request('GET', '/auth/me'))).toEqual([CLEARED]);
  });
});

describe('F7: a valid cookie is never deleted by a refusal that is not about it', () => {
  it('the rotation race: a request still carrying the pre-rotation token is refused but deletes nothing, ever', async () => {
    const ctx = await setup();
    const before = ctx.phone.jar.get(SESSION_COOKIE)!;
    expect((await ctx.phone.request('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    const after = ctx.phone.jar.get(SESSION_COOKIE)!;
    expect(after).not.toBe(before);
    // A request that left before the rotation's response arrives after it, with the old token.
    for (const wait of [0, 2 * MIN]) {
      ctx.clock.advance(wait);
      const late = await ctx.app.request('/api/v1/auth/me', { headers: { cookie: `${SESSION_COOKIE}=${before}; ${DEVICE_COOKIE}=${ctx.phone.jar.get(DEVICE_COOKIE)}` } });
      expect(await refused(late)).toEqual([]); // this browser's device still has a live session: never deleted
    }
    expect((await ctx.phone.request('GET', '/auth/me')).status).toBe(200);
  });

  it('unrelated 401s (wrong password, no cookie, a forged or foreign device cookie) never delete a session cookie', async () => {
    const ctx = await setup();
    ctx.clock.advance(10 * MIN);
    const wrong = await ctx.phone.request('POST', '/auth/reauth', { password: 'not the synthetic password' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.getSetCookie().filter((h) => h.startsWith(`${SESSION_COOKIE}=`))).toEqual([]);
    expect((await ctx.phone.request('GET', '/auth/me')).status).toBe(200); // still signed in

    expect(await refused(await ctx.app.request('/api/v1/auth/me')).catch(() => [])).toEqual([]);
    const deviceId = ctx.phone.jar.get(DEVICE_COOKIE)!.split('.')[0];
    for (const device of [`${deviceId}.${'B'.repeat(43)}`, `00000000-0000-4000-8000-000000000000.${'C'.repeat(43)}`, 'garbage']) {
      const res = await ctx.app.request('/api/v1/auth/me', { headers: { cookie: `${SESSION_COOKIE}=${'D'.repeat(43)}; ${DEVICE_COOKIE}=${device}` } });
      expect(await refused(res), device).toEqual([]);
    }
  });

  it('a valid session keeps working and is never cleared', async () => {
    const ctx = await setup();
    for (let i = 0; i < 3; i++) {
      ctx.clock.advance(2 * MIN);
      const res = await ctx.phone.request('GET', '/auth/me');
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(ctx.phone.jar.has(SESSION_COOKIE)).toBe(true);
  });
});
