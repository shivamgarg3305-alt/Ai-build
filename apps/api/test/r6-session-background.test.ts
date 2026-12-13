// R6 (docs/NOTIFICATIONS.md, "Browser notifications"; docs/SECURITY.md): the browser-notification check is a background
// request. It is authenticated exactly like any other request but is not activity: it never moves the session's idle
// clock, so an open tab alone never keeps a session alive. Absolute expiry, the 401 and a normal sign-in are unchanged.
// Synthetic owner; controlled clock; the network is blocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_HEADER, BACKGROUND_HEADER_VALUE } from '@assistant/shared';
import { createTestApp, loginOwner, registerOwner, sessionCookieHeader } from './helpers';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('no network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IDLE = 7 * DAY; // SESSION_POLICY_DEFAULTS.idleMs

async function setup(absoluteHours = 30 * 24) {
  let t = Date.parse('2026-12-10T09:00:00.000Z');
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const app = createTestApp({ env: { SESSION_TTL_HOURS: String(absoluteHours) }, overrides: { now: clock.now } });
  const token = await registerOwner(app.app);
  const poll = (tok: string, background = true) =>
    app.app.request('/api/v1/notifications?view=inbox', { headers: { ...sessionCookieHeader(tok), ...(background ? { [BACKGROUND_HEADER]: BACKGROUND_HEADER_VALUE } : {}) } });
  const lastSeen = async () => (await app.db.first<{ last_seen_at: string | null }>('SELECT last_seen_at FROM sessions ORDER BY created_at DESC LIMIT 1'))?.last_seen_at ?? null;
  return { ...app, clock, token, poll, lastSeen };
}

describe('R6: background notification checks never extend a session', () => {
  it('a background check is authenticated but does not move the idle clock; a foreground request does', async () => {
    const s = await setup();
    s.clock.advance(5 * MIN);
    expect((await s.poll(s.token, false)).status).toBe(200);
    const afterForeground = await s.lastSeen();
    expect(afterForeground).toBe(new Date(s.clock.now()).toISOString());
    s.clock.advance(5 * MIN);
    expect((await s.poll(s.token)).status).toBe(200);
    expect(await s.lastSeen()).toBe(afterForeground); // unchanged
  });

  it('idle expiry: checking every minute for 7 days does not keep the session; the 401 ends it and a sign-in starts again', async () => {
    const s = await setup();
    // A day of checks once a minute, then once an hour (the same rule; fewer requests): never activity.
    for (let i = 0; i < 24 * 60; i++) {
      s.clock.advance(MIN);
      expect((await s.poll(s.token)).status).toBe(200);
    }
    while (s.clock.now().getTime() < Date.parse('2026-12-10T09:00:00.000Z') + IDLE - HOUR) {
      s.clock.advance(HOUR);
      expect((await s.poll(s.token)).status).toBe(200);
    }
    s.clock.advance(HOUR);
    const ended = await s.poll(s.token);
    expect(ended.status).toBe(401);
    expect(((await ended.json()) as { error: { code: string } }).error.code).toBe('invalid_session');
    expect(await s.db.first('SELECT id FROM sessions')).toBeNull(); // removed, not just refused
    // Normal sign-in again: a new session, and checks work.
    const fresh = await loginOwner(s.app);
    expect((await s.poll(fresh)).status).toBe(200);
    expect((await s.poll(s.token)).status).toBe(401); // the old one stays dead
  });

  it('with the owner active (foreground requests) the same week keeps the session, as before', async () => {
    const s = await setup();
    for (let d = 0; d < 8; d++) {
      s.clock.advance(DAY);
      expect((await s.poll(s.token, false)).status).toBe(200);
      expect((await s.poll(s.token)).status).toBe(200);
    }
  });

  it('absolute expiry still applies, whatever the activity', async () => {
    const s = await setup(48); // a 2-day absolute lifetime
    for (let h = 0; h < 47; h++) {
      s.clock.advance(HOUR);
      expect((await s.poll(s.token, h % 2 === 0)).status).toBe(200);
    }
    s.clock.advance(HOUR + MIN);
    expect((await s.poll(s.token, false)).status).toBe(401);
    expect((await s.poll(s.token)).status).toBe(401);
  });

  it('the marker changes nothing else: state changes still need the CSRF check, and it never authenticates by itself', async () => {
    const s = await setup();
    expect((await s.app.request('/api/v1/notifications?view=inbox', { headers: { [BACKGROUND_HEADER]: BACKGROUND_HEADER_VALUE } })).status).toBe(401);
    const n = await s.app.request('/api/v1/notifications/x/read', { method: 'POST', headers: { ...sessionCookieHeader(s.token), [BACKGROUND_HEADER]: BACKGROUND_HEADER_VALUE } });
    expect(n.status).toBe(403); // no CSRF marker or origin: refused before anything else
  });
});
