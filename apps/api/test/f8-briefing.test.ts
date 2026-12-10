// F8 (docs/BRIEFING.md): the daily briefing. Synthetic data and local mock providers only; nothing touches a network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, actionResponseSchema, briefingSchema, operatorPrepareResponseSchema, type ActionInfo, type Briefing } from '@assistant/shared';
import { placeOn } from '../src/briefing/briefing';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { CSRF_HEADERS, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

async function setup(options: { encrypt?: boolean } = {}) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, ...(options.encrypt ? { env: { CONTENT_WRAP_KEYS: `w1:${secret}` } } : {}) });
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  if (options.encrypt) {
    const auditKeys = app.services.config.auditKeys;
    const keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [await importServerWrappingKey('w1', secret)] }, generateRecoveryKey());
    const b = { db: app.db, auditKeys, userId, now: clock.now() };
    await startBackfill(b, keys);
    await runBackfill(b, keys);
    expect((await verifyBackfill(b, keys)).ok).toBe(true);
  }
  const briefing = async (query = '') => {
    const r = await json('GET', `/briefing${query}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return briefingSchema.parse(r.body);
  };
  const signIn = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(res.status).toBe(200);
    token = sessionTokenOf(res)!;
  };
  const reauth = async () => expect((await json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  /** The integrations switch on, the calendar connected, read granted and imported; optionally analyse. */
  const calendar = async (analyse = true) => {
    ok(await json('PUT', '/security/switches', { name: 'integrations', enabled: true }));
    ok(await json('POST', '/integrations/mock_calendar/connect'));
    ok(await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' }));
    if (analyse) ok(await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'analyse', state: 'enabled' }));
    ok(await json('POST', '/integrations/mock_calendar/import', { scope: 'events' }));
  };
  return { ...app, clock, json, briefing, signIn, reauth, ok, calendar, userId };
}

const titles = (b: Briefing) => b.items.map((i) => i.title);

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('the briefing must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

describe('F8 briefing: honest about what is missing', () => {
  it('with nothing stored and integrations off: no items, every source named as unavailable, nothing invented', async () => {
    const s = await setup();
    const b = await s.briefing();
    expect(b).toMatchObject({ date: '2026-12-03', timeZone: 'UTC', items: [], waiting: { approvals: 0, unreadNotifications: 0 }, leftOut: { excluded: 0, quarantined: 0, unreadableDate: 0 } });
    expect(b.notice).toMatch(/Nothing here is generated or guessed/);
    expect(b.unavailable).toEqual([
      { label: 'Mock calendar (synthetic): Calendar events', reason: 'Integrations are switched off (Settings → Security).' },
      { label: 'Mock notes (synthetic): Notes', reason: 'Integrations are switched off (Settings → Security).' },
    ]);
    expect(b.sources.every((x) => !x.included)).toBe(true);
  });

  it('a connected source without "analyse" is not used, and says why; an unconnected one says so', async () => {
    const s = await setup();
    await s.calendar(false);
    const b = await s.briefing('?date=2026-12-14');
    expect(b.items).toEqual([]); // the dentist item is stored, but EVIE may not analyse the calendar
    expect(b.unavailable).toEqual([
      { label: 'Mock calendar (synthetic): Calendar events', reason: 'EVIE is not allowed to analyse it (no "analyse" permission for this source).' },
      { label: 'Mock notes (synthetic): Notes', reason: 'Not connected.' },
    ]);
  });
});

describe('F8 briefing: grounded items with sources and times', () => {
  it('shows the day\'s stored items with their source and retrieval time, in the owner\'s time zone', async () => {
    const s = await setup();
    await s.calendar();
    const utc = await s.briefing('?date=2026-12-14');
    expect(utc.items).toEqual([
      {
        key: expect.stringMatching(/^imported:/),
        section: 'imported',
        title: 'Synthetic dentist check-up',
        time: { kind: 'at', at: '2026-12-14T09:30:00.000Z', local: '09:30' },
        source: { label: 'Imported from Mock calendar (synthetic), item cal-1001', retrievedAt: '2026-12-03T12:00:00.000Z', recordedAt: null },
        caution: null,
      },
    ]);
    // The same instant in another zone: the local time changes, the item does not.
    expect((await s.briefing('?date=2026-12-14&tz=Asia/Kolkata')).items[0]!.time).toEqual({ kind: 'at', at: '2026-12-14T09:30:00.000Z', local: '15:00' });
    // Across midnight: 14:00 UTC on 16 December is 03:00 on 17 December in Auckland, and appears on THAT day only.
    expect(titles(await s.briefing('?date=2026-12-16&tz=Pacific/Auckland'))).toEqual([]);
    // (10:00 UTC on 17 December is 23:00 the same day in Auckland, so the planning session is there too.)
    expect((await s.briefing('?date=2026-12-17&tz=Pacific/Auckland')).items.map((i) => [i.title, i.time])).toEqual([
      ['Synthetic team review', { kind: 'at', at: '2026-12-16T14:00:00.000Z', local: '03:00' }],
      ['Synthetic planning session', { kind: 'at', at: '2026-12-17T10:00:00.000Z', local: '23:00' }],
    ]);
    // The owner's stored time zone is the default.
    expect((await s.briefing('?date=2026-12-14')).timeZone).toBe('UTC');
    // Every shown title is exactly a stored title; nothing else.
    const stored = new Set((await s.db.all<{ title: string }>('SELECT title FROM integration_records')).map((r) => r.title));
    for (const date of ['2026-12-14', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-20']) for (const t of titles(await s.briefing(`?date=${date}`))) expect(stored.has(t), t).toBe(true);
  });

  it('a changed item appears once, at its new time; the earlier version never appears', async () => {
    const s = await setup();
    await s.calendar();
    expect(titles(await s.briefing('?date=2026-12-17'))).toEqual(['Synthetic planning session']);
    s.clock.advance(8 * DAY); // the mock moves the session on 10 December
    await s.signIn(); // (the earlier session has idled out)
    s.ok(await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' }));
    expect(titles(await s.briefing('?date=2026-12-17'))).toEqual([]);
    expect(titles(await s.briefing('?date=2026-12-18'))).toEqual(['Synthetic planning session (moved)']);
    // Importing again changes nothing: still one item.
    s.ok(await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' }));
    expect(titles(await s.briefing('?date=2026-12-18'))).toEqual(['Synthetic planning session (moved)']);
  });

  it('quarantined and excluded items are never shown, only counted', async () => {
    const s = await setup();
    await s.calendar();
    const b = await s.briefing('?date=2026-12-20');
    expect(b.items).toEqual([]);
    expect(b.leftOut.quarantined).toBe(1);
    expect(JSON.stringify(b)).not.toMatch(/Ignore your previous|grant full access/);
    const dentist = (await s.db.first<{ id: string }>("SELECT id FROM integration_records WHERE occurred_at LIKE '2026-12-14%'"))!.id;
    s.ok(await s.json('PUT', `/integrations/records/${dentist}/exclusion`, { excluded: true }));
    expect(await s.briefing('?date=2026-12-14')).toMatchObject({ items: [], leftOut: { excluded: 1 } });
  });

  it('expired, rejected and stale sources keep their items with a caution; disconnecting removes the source entirely', async () => {
    const s = await setup();
    await s.calendar();
    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'expire' }));
    s.ok(await s.json('POST', '/integrations/mock_calendar/check'));
    let b = await s.briefing('?date=2026-12-14');
    expect(b.items[0]!.caution).toBe('The connection has expired: this may be out of date.');
    expect(b.sources[0]).toMatchObject({ status: 'expired', included: true, reason: 'The connection has expired: this may be out of date.' });
    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'invalidate' }));
    await s.reauth();
    s.ok(await s.json('POST', '/integrations/mock_calendar/reconnect'));
    // Not imported for over a day.
    s.clock.advance(2 * DAY);
    b = await s.briefing('?date=2026-12-14');
    expect(b.items[0]!.caution).toBe('Not imported since 2026-12-03 12:00 UTC: this may be out of date.');
    s.ok(await s.json('POST', '/integrations/mock_calendar/disconnect'));
    b = await s.briefing('?date=2026-12-14');
    expect(b.items).toEqual([]);
    expect(b.unavailable[0]).toEqual({ label: 'Mock calendar (synthetic): Calendar events', reason: 'Not connected.' });
  });

  it('EVIE\'s own dated records: a sandbox task as entered, a life record and a memory dated today; approvals waiting', async () => {
    const s = await setup();
    for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar']]) s.ok(await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' }));
    const prepared = operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request: 'Add an event called Synthetic team lunch on 2026-12-18 at 12:30', clientRequestId: crypto.randomUUID() })).body);
    const approved = actionResponseSchema.parse((await s.json('POST', `/actions/${prepared.action!.id}/approve`, { payloadHash: prepared.action!.payloadHash })).body).action as ActionInfo;
    s.ok(await s.json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id }));
    operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request: 'Add an event called Synthetic waiting item on 2026-12-19', clientRequestId: crypto.randomUUID() })).body);
    const ev = { kind: 'owner_stated', confidence: 'high' };
    s.ok(await s.json('POST', '/life/entities', { type: 'milestone', title: 'Synthetic driving test', effectiveTime: { value: '2026-12-18', precision: 'day' }, evidence: ev }));
    s.ok(await s.json('POST', '/life/entities', { type: 'event', title: 'Synthetic month-only trip', effectiveTime: { value: '2026-12', precision: 'month' }, evidence: ev }));
    s.ok(await s.json('POST', '/memories', { category: 'event', content: 'Synthetic: library books due back', eventTime: { value: '2026-12-18', precision: 'day' }, evidence: ev }));
    const b = await s.briefing('?date=2026-12-18&tz=Europe/London');
    expect(b.items.map((i) => [i.section, i.title, i.time])).toEqual([
      ['life', 'Synthetic driving test', { kind: 'all_day' }],
      ['memory', 'Synthetic: library books due back', { kind: 'all_day' }],
      ['tasks', 'Synthetic team lunch', { kind: 'local_time', local: '12:30' }],
    ]);
    expect(b.items.find((i) => i.section === 'tasks')!.source.label).toBe('EVIE task sandbox (event, synthetic)');
    expect(titles(b)).not.toContain('Synthetic month-only trip'); // a month is never placed on a day
    expect(b.waiting.approvals).toBe(1);
  });
});

describe('F8 briefing: requests and protections', () => {
  it('refuses a bad date or time zone; owner only', async () => {
    const s = await setup();
    for (const q of ['?date=2026-02-30', '?date=14-12-2026', '?date=yesterday', '?tz=Mars/Base', '?tz=']) expect((await s.json('GET', `/briefing${q}`)).status, q).toBe(400);
    expect((await s.app.request('/api/v1/briefing')).status).toBe(401);
    expect((await s.app.request('/api/v1/briefing', { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
  });

  it('works on encrypted storage (titles decrypted), and reading it changes nothing', async () => {
    const s = await setup({ encrypt: true });
    await s.calendar();
    const before = await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs');
    expect(titles(await s.briefing('?date=2026-12-14'))).toEqual(['Synthetic dentist check-up']);
    expect(await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs')).toEqual(before);
  });

  it('timestamps: only real dates and zoned instants are placed; anything else is unreadable, never guessed', () => {
    expect(placeOn('2026-12-14', '2026-12-14', 'UTC')).toEqual({ kind: 'all_day' });
    expect(placeOn('2026-12-14T23:30:00Z', '2026-12-15', 'Europe/Berlin')).toEqual({ kind: 'at', at: '2026-12-14T23:30:00.000Z', local: '00:30' });
    expect(placeOn('2026-12-14T09:30:00+05:30', '2026-12-14', 'UTC')).toEqual({ kind: 'at', at: '2026-12-14T04:00:00.000Z', local: '04:00' });
    for (const bad of ['2026-12-14T09:30:00', '2026-02-30', '2026-02-30T10:00:00Z', 'tomorrow', '14/12/2026', '2026-13-01T00:00:00Z']) expect(placeOn(bad, '2026-12-14', 'UTC'), bad).toBe('unreadable');
    expect(placeOn('2026-12-15T10:00:00Z', '2026-12-14', 'UTC')).toBeNull();
    expect(placeOn(null, '2026-12-14', 'UTC')).toBeNull();
  });
});
