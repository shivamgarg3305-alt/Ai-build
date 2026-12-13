// R6 (docs/NOTIFICATIONS.md, "Proactive"): proactive notifications from recorded dates and states only, exactly once,
// in-app only. Synthetic records; no AI provider; the network is blocked. The clock starts at 2026-12-10T09:00Z.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, actionResponseSchema, notificationSchema, operatorPrepareResponseSchema, proactiveStatusSchema, type NotificationInfo, type ProactivePreferences } from '@assistant/shared';
import { createLogger } from '../src/logger';
import { runProactive } from '../src/notifications/proactive';
import { startProactiveScheduler } from '../src/notifications/scheduler';
import { PASSWORD } from './helpers';
import { reasoningSetup } from './reasoning-setup';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('notifications must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const HOUR = 60 * 60_000;
const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);

async function setup() {
  const s = await reasoningSetup();
  const prefs = async (proactive: Partial<ProactivePreferences>, extra: Record<string, unknown> = {}) => {
    const current = (await s.json('GET', '/notifications/preferences')).body!['preferences'];
    ok(await s.json('PUT', '/notifications/preferences', { ...current, ...extra, proactive: { ...current.proactive, ...proactive } }));
  };
  const list = async (view: 'inbox' | 'history' = 'inbox'): Promise<NotificationInfo[]> => {
    const r = await s.json('GET', `/notifications?view=${view}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body!['notifications'] as unknown[]).map((n) => notificationSchema.parse(n));
  };
  const signals = async (view: 'inbox' | 'history' = 'inbox') => (await list(view)).map((n) => n.source.signal).sort();
  const goal = async (title: string, details: Record<string, unknown>) => {
    const r = await s.json('POST', '/life/entities', { type: 'goal', title, details });
    ok(r);
    return r.body!['entity'].id as string;
  };
  const prepare = async (request: string) => operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request, clientRequestId: crypto.randomUUID() })).body);
  const sandboxEvent = async (request: string) => {
    const prepared = await prepare(request);
    const approved = actionResponseSchema.parse((await s.json('POST', `/actions/${prepared.action!.id}/approve`, { payloadHash: prepared.action!.payloadHash })).body).action!;
    ok(await s.json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id }));
    return (await s.db.first<{ id: string }>('SELECT id FROM operator_sandbox_items ORDER BY rowid DESC LIMIT 1'))!.id;
  };
  for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar']]) ok(await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' }));
  return { ...s, prefs, list, signals, goal, prepare, sandboxEvent };
}
const owner = { kind: 'owner_stated', confidence: 'high' };

describe('R6: nothing unless recorded and wanted', () => {
  it('defaults: reminders are off; only an action waiting for approval is told; nothing is invented', async () => {
    const s = await setup();
    await s.goal('Synthetic: past goal', { horizon: 'daily', targetDate: '2026-12-05' });
    await s.goal('Synthetic: no date', { horizon: 'lifelong' });
    await s.sandboxEvent('Add an event called Synthetic dentist on 2026-12-10 at 08:00');
    expect(await s.signals()).toEqual([]);
    const pending = await s.prepare('Add an event called Synthetic waiting item on 2026-12-19');
    const inbox = await s.list();
    expect(inbox.map((n) => [n.source.signal, n.title, n.about])).toEqual([['approval.pending', 'An action is waiting for your approval', { kind: 'action', id: pending.action!.id, title: null }]]);
    expect(inbox[0]!.reason).toMatch(/EVIE does nothing until you approve it/);
    // The engine never approves or runs anything.
    expect((await s.db.first<{ status: string }>('SELECT status FROM action_requests WHERE id = ?', [pending.action!.id]))!.status).toBe('awaiting_approval');
    expect(await s.signals()).toEqual(['approval.pending']); // exactly once
    // Approvals off: a new one is not told.
    await s.prefs({ approvals: false });
    await s.prepare('Add an event called Synthetic second waiting item on 2026-12-20');
    expect(await s.signals()).toEqual(['approval.pending']);
  });
});

describe('R6: goal dates (recorded dates only)', () => {
  it('due soon within the lead days, overdue when active and past; completed, paused, undated and far goals never', async () => {
    const s = await setup();
    await s.prefs({ goalDeadlines: { enabled: true, leadDays: 2 }, overdueGoals: true, timeZone: 'UTC' });
    const soon = await s.goal('Synthetic: call the bank', { horizon: 'daily', targetDate: '2026-12-11' });
    await s.goal('Synthetic: December savings', { horizon: 'monthly', targetDate: '2026-12' }); // ends 31 December: too far
    const late = await s.goal('Synthetic: file the form', { horizon: 'short', targetDate: '2026-12-05' });
    const done = await s.goal('Synthetic: finished', { horizon: 'daily', targetDate: '2026-12-01' });
    ok(await s.json('POST', `/life/entities/${done}/versions`, { change: 'state', details: { goalState: 'completed' }, note: 'Synthetic: done', evidence: owner }));
    const paused = await s.goal('Synthetic: paused', { horizon: 'daily', targetDate: '2026-12-02' });
    ok(await s.json('POST', `/life/entities/${paused}/versions`, { change: 'state', details: { goalState: 'paused' }, note: 'Synthetic: later' }));
    await s.goal('Synthetic: lifelong', { horizon: 'lifelong' });
    const inbox = await s.list();
    expect(inbox.map((n) => [n.source.signal, n.title, n.about?.id, n.about?.title]).sort()).toEqual([
      ['goal.due_soon', 'A goal is due in 1 day', soon, 'Synthetic: call the bank'],
      ['goal.overdue', 'A goal\'s target date has passed', late, 'Synthetic: file the form'],
    ]);
    expect(inbox.find((n) => n.source.signal === 'goal.overdue')!.body).toBe('Recorded target: 2026-12-05 (UTC); no completion is recorded. If it changed, record that in Life, Goals (completed, paused or abandoned).');
    // The record's name is never stored in the notification (it is read live).
    expect(JSON.stringify(await s.db.all('SELECT title, body, reason FROM notifications'))).not.toMatch(/Synthetic/);
    // Exactly once: later checks do not repeat; the due-soon goal becomes overdue after its date (a new occurrence).
    expect((await s.list()).length).toBe(2);
    s.clock.advance(48 * HOUR); // 2026-12-12
    expect(await s.signals()).toEqual(['goal.due_soon', 'goal.overdue', 'goal.overdue']);
    // Recording completion ends it: no more notifications for that goal.
    ok(await s.json('POST', `/life/entities/${late}/versions`, { change: 'state', details: { goalState: 'completed' }, note: 'Synthetic: filed', evidence: owner }));
    s.clock.advance(24 * HOUR);
    expect((await s.list('history')).length).toBe(3);
  });

  it('the owner\'s time zone decides the day: overdue in Kiritimati (UTC+14) before it is in UTC', async () => {
    const s = await setup();
    s.clock.advance(2 * HOUR); // 2026-12-10T11:00Z: 2026-12-11 01:00 in Kiritimati
    await s.goal('Synthetic: today\'s goal', { horizon: 'daily', targetDate: '2026-12-10' });
    await s.prefs({ overdueGoals: true, timeZone: 'UTC' });
    expect(await s.signals()).toEqual([]);
    await s.prefs({ timeZone: 'Pacific/Kiritimati' });
    const [n] = await s.list();
    expect(n).toMatchObject({ source: { signal: 'goal.overdue' }, body: expect.stringContaining('(Pacific/Kiritimati)') });
    expect((await s.json('PUT', '/notifications/preferences', { ...(await s.json('GET', '/notifications/preferences')).body!['preferences'], proactive: { ...(await s.json('GET', '/notifications/preferences')).body!['preferences'].proactive, timeZone: 'Not/AZone' } })).status).toBe(400);
  });
});

describe('R6: dated tasks and events, reviews, quiet hours', () => {
  it('on its day at its time; late within the day says so; a past day is recorded as missed, never sent late', async () => {
    const s = await setup();
    await s.prefs({ taskReminders: true, timeZone: 'UTC' });
    const later = await s.sandboxEvent('Add an event called Synthetic plumber visit on 2026-12-10 at 15:00');
    const earlier = await s.sandboxEvent('Add an event called Synthetic morning call on 2026-12-10 at 08:30');
    await s.sandboxEvent('Add an event called Synthetic old meeting on 2026-12-08 at 10:00');
    let inbox = await s.list();
    expect(inbox.map((n) => [n.title, n.about?.id, n.about?.title])).toEqual([['An event is today at 08:30', earlier, 'Synthetic morning call']]);
    expect(inbox[0]!.body).toMatch(/Sent at 09:0\d, later than its time \(08:30\): EVIE was not running or checking then\./);
    s.clock.advance(6 * HOUR + 5 * 60_000); // 15:05
    inbox = await s.list();
    expect(inbox.map((n) => n.about?.id).sort()).toEqual([earlier, later].sort());
    expect(inbox.find((n) => n.about?.id === later)!.body).not.toMatch(/later than its time/);
    s.clock.advance(HOUR);
    expect((await s.list()).length).toBe(2);
    expect(await s.db.all("SELECT rule, outcome FROM proactive_events WHERE outcome = 'stale'")).toEqual([{ rule: 'task.due', outcome: 'stale' }]);
  });

  it('review reminders only at their time and only when no review is recorded; monthly on the 1st for the month just ended', async () => {
    const s = await setup();
    await s.prefs({ dailyReview: '18:00', monthlyReview: '09:00', timeZone: 'UTC' });
    expect(await s.signals()).toEqual([]);
    s.clock.advance(9 * HOUR + 30 * 60_000); // 18:30
    expect(await s.signals()).toEqual(['review.daily']);
    // The next day: the review is recorded before the reminder time, so none is sent.
    s.clock.advance(24 * HOUR - 2 * HOUR); // 2026-12-11 16:30
    ok(await s.json('POST', '/goals/reviews', { kind: 'daily', period: '2026-12-11', timeZone: 'UTC' }));
    s.clock.advance(3 * HOUR);
    expect(await s.signals()).toEqual(['review.daily']);
    // 1 January 2027, 10:00: the December review is due.
    s.clock.advance(Date.parse('2027-01-01T10:00:00Z') - s.clock.now().getTime());
    ok(await s.json('POST', '/auth/login', { email: 'owner@example.test', password: PASSWORD })); // three weeks later: a new session
    const monthly = (await s.list()).find((n) => n.source.signal === 'review.monthly')!;
    expect(monthly.body).toMatch(/^No monthly review is recorded for 2026-12 yet/);
  });

  it('quiet hours hold a reminder until they end (kept in history meanwhile); a category turned off keeps it in history only', async () => {
    const s = await setup();
    await s.prefs({ overdueGoals: true, timeZone: 'UTC' }, { quietHours: { start: '08:00', end: '12:00', timeZone: 'UTC' } });
    await s.goal('Synthetic: overdue', { horizon: 'daily', targetDate: '2026-12-01' });
    expect(await s.signals('inbox')).toEqual([]);
    const held = (await s.list('history')).find((n) => n.source.signal === 'goal.overdue')!;
    expect(held).toMatchObject({ delivery: 'quiet_hours', visible: false });
    s.clock.advance(3 * HOUR + 5 * 60_000); // 12:05
    expect(await s.signals('inbox')).toEqual(['goal.overdue']);
    // Life notifications off: a new reminder is kept in history only.
    const current = (await s.json('GET', '/notifications/preferences')).body!['preferences'];
    ok(await s.json('PUT', '/notifications/preferences', { ...current, categories: { ...current.categories, life: { enabled: false, minimumPriority: 'low' } } }));
    await s.goal('Synthetic: another overdue', { horizon: 'daily', targetDate: '2026-12-02' });
    await s.list();
    const hidden = (await s.list('history')).filter((n) => n.source.signal === 'goal.overdue' && n.delivery === 'preference');
    expect(hidden).toHaveLength(1);
  });
});

describe('R6: connected-source availability', () => {
  it('unreachable and reachable again, once each (repeats counted); none after disconnecting; off when not wanted', async () => {
    const s = await setup();
    ok(await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true }));
    ok(await s.json('POST', '/integrations/mock_calendar/connect'));
    ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'outage' }));
    ok(await s.json('POST', '/integrations/mock_calendar/check'));
    ok(await s.json('POST', '/integrations/mock_calendar/check'));
    let inbox = await s.list();
    expect(inbox.map((n) => [n.source.signal, n.title, n.occurrences])).toEqual([['connection.unavailable', 'Mock calendar (synthetic): could not be reached', 1]]);
    ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'restore' }));
    ok(await s.json('POST', '/integrations/mock_calendar/check'));
    inbox = await s.list();
    expect(inbox.map((n) => n.source.signal).sort()).toEqual(['connection.recovered', 'connection.unavailable']);
    // Off: a new outage is not told. Disconnected: nothing can be checked, so nothing is told.
    await s.prefs({ sourceAvailability: false });
    ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'outage' }));
    s.clock.advance(25 * HOUR);
    ok(await s.json('POST', '/integrations/mock_calendar/check'));
    ok(await s.json('POST', '/integrations/mock_calendar/disconnect'));
    expect((await s.json('POST', '/integrations/mock_calendar/check')).status).toBe(409);
    expect((await s.list('history')).length).toBe(2);
    // (Reset the mock service's in-memory outage for the rest of this file.)
    ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'restore' }));
  });
});

describe('R6: exactly once, restarts and failures', () => {
  it('a claim left by a crashed run is retried once; a fresh claim by another run is left alone; overlapping runs are one', async () => {
    const s = await setup();
    await s.prefs({ overdueGoals: true, timeZone: 'UTC' });
    const g = await s.goal('Synthetic: overdue', { horizon: 'daily', targetDate: '2026-12-01' });
    const ts = (ms: number) => new Date(s.clock.now().getTime() - ms).toISOString();
    // A crash after claiming, 20 minutes ago (no notification raised): taken over and notified.
    await s.db.run("INSERT INTO proactive_events (id, user_id, occurrence_key, rule, scheduled_for, outcome, attempts, created_at, updated_at) VALUES ('c1', ?, ?, 'goal.overdue', '2026-12-01', 'claimed', 1, ?, ?)", [s.userId, `goal.overdue:${g}:2026-12-01`, ts(20 * 60_000), ts(20 * 60_000)]);
    expect(await s.signals()).toEqual(['goal.overdue']);
    expect(await s.db.first('SELECT outcome, attempts FROM proactive_events WHERE id = ?', ['c1'])).toEqual({ outcome: 'notified', attempts: 2 });
    // A fresh claim (another run in progress) is not taken.
    const g2 = await s.goal('Synthetic: second', { horizon: 'daily', targetDate: '2026-12-02' });
    await s.db.run("INSERT INTO proactive_events (id, user_id, occurrence_key, rule, scheduled_for, outcome, attempts, created_at, updated_at) VALUES ('c2', ?, ?, 'goal.overdue', '2026-12-02', 'claimed', 1, ?, ?)", [s.userId, `goal.overdue:${g2}:2026-12-02`, ts(60_000), ts(60_000)]);
    expect(await s.signals()).toEqual(['goal.overdue']);
    // A failed one is retried.
    await s.db.run("UPDATE proactive_events SET outcome = 'failed', updated_at = ? WHERE id = 'c2'", [ts(1000)]);
    expect(await s.signals()).toEqual(['goal.overdue', 'goal.overdue']);
    // Overlapping runs in one process share one run: no duplicates.
    await s.goal('Synthetic: third', { horizon: 'daily', targetDate: '2026-12-03' });
    const ctx = { db: s.db, userId: s.userId, now: s.clock.now() };
    const [a, b] = await Promise.all([runProactive(ctx, 'scheduler'), runProactive(ctx, 'request')]);
    expect(a).toBe(b);
    expect((await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE signal = 'goal.overdue'"))!.n).toBe(3);
    // A notified occurrence is final in the database.
    await expect(s.db.run("UPDATE proactive_events SET outcome = 'claimed' WHERE id = 'c1'")).rejects.toThrow(/proactive_event_final/);
    await expect(s.db.run("DELETE FROM proactive_events")).rejects.toThrow(/append_only/);
  });

  it('the scheduler never overlaps, survives a failing tick, and stops cleanly', async () => {
    let release!: () => void;
    let calls = 0;
    let fail = true;
    const scheduler = startProactiveScheduler({
      intervalMs: 3_600_000,
      firstDelayMs: 3_600_000,
      logger: createLogger({ level: 'silent' }),
      run: async () => {
        calls++;
        if (fail) {
          fail = false;
          throw new Error('synthetic failure');
        }
        await new Promise<void>((r) => (release = r));
      },
    });
    await scheduler.tick(); // fails, is logged, does not throw
    const first = scheduler.tick();
    await scheduler.tick(); // overlapping: skipped
    release();
    await first;
    expect(calls).toBe(2);
    scheduler.stop();
    await scheduler.tick();
    expect(calls).toBe(2);
  });
});

describe('R6: history, status and access', () => {
  it('read, unread and dismiss keep the history; the status is honest about channels; owner only', async () => {
    const s = await setup();
    await s.prepare('Add an event called Synthetic waiting item on 2026-12-19');
    const [n] = await s.list();
    ok(await s.json('POST', `/notifications/${n!.id}/read`));
    expect((await s.list())[0]!.read).toBe(true);
    ok(await s.json('POST', `/notifications/${n!.id}/unread`));
    ok(await s.json('POST', `/notifications/${n!.id}/dismiss`));
    expect(await s.list()).toEqual([]);
    expect((await s.list('history')).map((x) => [x.id, x.dismissed])).toEqual([[n!.id, true]]);
    const status = proactiveStatusSchema.parse((await s.json('GET', '/notifications/proactive')).body);
    expect(status).toMatchObject({ scheduler: { mode: 'on_request_only', intervalMinutes: 0 }, channels: { inApp: 'working', browser: 'while_open', webPush: 'blocked', android: 'blocked' }, healthChecks: { enabled: false, minIntervalMinutes: 60, maxIntervalMinutes: 360 }, lastRun: { trigger: 'request', error: null } });
    for (const path of ['/notifications/proactive', '/notifications']) {
      expect((await s.app.request(`/api/v1${path}`)).status).toBe(401);
      expect((await s.app.request(`/api/v1${path}`, { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
    }
  });
});
