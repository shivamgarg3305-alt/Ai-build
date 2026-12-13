// R6 (docs/NOTIFICATIONS.md, "Owner reminders", "Scheduled source checks", "Scheduler reliability"): reminders the owner
// writes, scheduled source checks, and the background scheduler under a controlled clock. Synthetic data only; no AI
// provider; the network is blocked. The API clock starts at 2026-12-10T09:00Z; background ticks get explicit times.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, reminderSchema, type NotificationInfo, type ProactivePreferences, type Reminder } from '@assistant/shared';
import { providerOf } from '../src/integrations/providers';
import { healthCheckIntervalMinutes } from '../src/integrations/scheduled-health';
import type { Database } from '../src/db/types';
import { createLogger } from '../src/logger';
import { backgroundTick } from '../src/notifications/background';
import { zonedInstant } from '../src/notifications/proactive';
import { startProactiveScheduler } from '../src/notifications/scheduler';
import { listNotifications, quietUntil } from '../src/notifications/service';
import { reasoningSetup } from './reasoning-setup';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('R6 must not touch the network')));
});
afterEach(() => {
  vi.useRealTimers();
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const MIN = 60_000;
const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
const at = (iso: string) => new Date(iso);

async function setup(options: { encrypt?: boolean } = {}) {
  const s = await reasoningSetup(options);
  const prefs = async (proactive: Partial<ProactivePreferences>, extra: Record<string, unknown> = {}) => {
    const current = (await s.json('GET', '/notifications/preferences')).body!['preferences'];
    ok(await s.json('PUT', '/notifications/preferences', { ...current, ...extra, proactive: { ...current.proactive, ...proactive } }));
  };
  const create = async (text: string, date: string, time: string, timeZone?: string): Promise<Reminder> => {
    const r = await s.json('POST', '/reminders', { text, date, time, ...(timeZone ? { timeZone } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return reminderSchema.parse(r.body!['reminder']);
  };
  const get = async (id: string) => reminderSchema.parse((await s.json('GET', `/reminders/${id}`)).body!['reminder']);
  const deps = (db: Database = s.db) => ({ db, auditKeys: s.services.config.auditKeys, forcedOff: s.services.config.emergencyDisabled });
  const tick = (iso: string, db?: Database) => backgroundTick(deps(db), at(iso));
  const notes = async (iso: string, view: 'inbox' | 'history' = 'history'): Promise<NotificationInfo[]> => (await listNotifications({ db: s.db, userId: s.userId, now: at(iso) }, view)).notifications;
  const reminderNotes = async (iso: string, view: 'inbox' | 'history' = 'history') => (await notes(iso, view)).filter((n) => n.source.signal === 'reminder.due');
  return { ...s, prefs, create, get, deps, tick, notes, reminderNotes };
}

describe('R6 owner reminders: the owner\'s words and dates, every version kept', () => {
  it('create, edit, complete and cancel keep every version; stale, final and past changes are refused', async () => {
    const s = await setup();
    const r = await s.create('Synthetic: water the plants', '2026-12-10', '18:00', 'Europe/London');
    expect(r).toMatchObject({ version: 1, status: 'scheduled', text: 'Synthetic: water the plants', date: '2026-12-10', time: '18:00', timeZone: 'Europe/London', delivery: { state: 'waiting', late: false } });
    expect(r.history.map((h) => [h.version, h.change, h.text])).toEqual([[1, 'created', 'Synthetic: water the plants']]);

    // Refused: a time already passed where it is set, an impossible date, an unknown zone, empty or overlong text.
    const bad = [
      { text: 'Synthetic: too late', date: '2026-12-10', time: '08:59', timeZone: 'Europe/London' },
      { text: 'Synthetic: no such day', date: '2027-02-30', time: '08:00' },
      { text: 'Synthetic: nowhere', date: '2027-01-01', time: '08:00', timeZone: 'Mars/Olympus_Mons' },
      { text: '   ', date: '2027-01-01', time: '08:00' },
      { text: 'x'.repeat(501), date: '2027-01-01', time: '08:00' },
      { text: 'Synthetic: bad time', date: '2027-01-01', time: '24:00' },
    ];
    for (const body of bad) expect((await s.json('POST', '/reminders', body)).status, JSON.stringify(body)).toBe(400);
    expect(JSON.stringify((await s.json('POST', '/reminders', bad[0])).body)).toMatch(/already passed in Europe\/London/);
    // A time still ahead in its own zone is accepted although it has passed in UTC (Kiritimati is UTC+14).
    await s.create('Synthetic: far east', '2026-12-10', '23:30', 'Pacific/Kiritimati');

    // The owner's time zone is the default.
    await s.prefs({ timeZone: 'Asia/Kolkata' });
    const d = await s.create('Synthetic: default zone', '2026-12-11', '07:00');
    expect(d.timeZone).toBe('Asia/Kolkata');

    // Edit: a new version; the earlier text stays in the history.
    let e = await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 1, text: 'Synthetic: water the plants and the herbs' });
    ok(e);
    let cur = reminderSchema.parse(e.body!['reminder']);
    expect(cur.version).toBe(2);
    expect(cur.history.map((h) => [h.version, h.change, h.text, h.time])).toEqual([
      [1, 'created', 'Synthetic: water the plants', '18:00'],
      [2, 'edited', 'Synthetic: water the plants and the herbs', '18:00'],
    ]);
    // An edit that changes nothing makes no version.
    expect(reminderSchema.parse((await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 2, text: 'Synthetic: water the plants and the herbs' })).body!['reminder']).version).toBe(2);
    // A stale version (another device) is refused, never overwritten; so is moving it into the past.
    expect((await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 1, time: '19:00' })).body).toMatchObject({ error: { code: 'reminder_changed' } });
    expect((await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 2, date: '2026-12-09' })).status).toBe(400);
    expect((await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 2 })).status).toBe(400);
    e = await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 2, time: '19:00' });
    ok(e);
    // Complete: final. Further changes are refused; the history stays.
    ok(await s.json('POST', `/reminders/${r.id}/complete`, { expectedVersion: 3 }));
    cur = await s.get(r.id);
    expect(cur).toMatchObject({ status: 'completed', version: 4, delivery: { state: 'not_sent' } });
    expect(cur.history.map((h) => h.change)).toEqual(['created', 'edited', 'edited', 'completed']);
    for (const [method, path, body] of [['PATCH', `/reminders/${r.id}`, { expectedVersion: 4, text: 'Synthetic: again' }], ['POST', `/reminders/${r.id}/cancel`, { expectedVersion: 4 }], ['POST', `/reminders/${r.id}/complete`, { expectedVersion: 4 }]] as const) {
      expect((await s.json(method, path, body)).body).toMatchObject({ error: { code: 'reminder_final' } });
    }
    ok(await s.json('POST', `/reminders/${d.id}/cancel`, { expectedVersion: 1 }));
    expect((await s.get(d.id)).status).toBe('cancelled');
    expect(((await s.json('GET', '/reminders?status=cancelled')).body!['reminders'] as Reminder[]).map((x) => x.id)).toEqual([d.id]);
    expect(((await s.json('GET', '/reminders')).body!['reminders'] as Reminder[]).map((x) => x.status)).toEqual(['scheduled', 'cancelled', 'completed']); // scheduled first, then most recently changed
    expect((await s.json('GET', '/reminders?status=deleted')).status).toBe(400);
    expect((await s.json('GET', `/reminders/${crypto.randomUUID()}`)).status).toBe(404);

    // Audit: every change, with ids and versions only, never the text.
    const audit = await s.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event LIKE 'reminder.%' ORDER BY rowid");
    expect(audit.map((a) => a.event)).toEqual(['reminder.created', 'reminder.created', 'reminder.created', 'reminder.edited', 'reminder.edited', 'reminder.completed', 'reminder.cancelled']);
    expect(audit.map((a) => a.metadata).join('\n')).not.toMatch(/Synthetic|plants|herbs/);

    // The database keeps the history: versions never change, the current row never moves without one, nothing is deleted.
    await expect(s.db.run("UPDATE owner_reminder_versions SET text = 'Synthetic: rewritten' WHERE reminder_id = ?", [r.id])).rejects.toThrow(/append_only|dual_write_required/);
    await expect(s.db.run("UPDATE owner_reminder_versions SET due_time = '07:00' WHERE reminder_id = ?", [r.id])).rejects.toThrow(/append_only/);
    await expect(s.db.run("UPDATE owner_reminders SET due_time = '07:00', version = version + 1 WHERE id = ?", [r.id])).rejects.toThrow(/reminder_history_required/);
    const other = (await s.json('GET', '/reminders?status=scheduled')).body!['reminders'][0] as Reminder;
    await expect(s.db.run("UPDATE owner_reminders SET due_time = '07:00' WHERE id = ?", [other.id])).rejects.toThrow(/reminder_history_required/);
    await expect(s.db.run('DELETE FROM owner_reminder_versions')).rejects.toThrow(/append_only/);
    await expect(s.db.run('DELETE FROM owner_reminders')).rejects.toThrow(/append_only/);
  });

  it('is the owner\'s only: no session, a family session, or another account\'s id get nothing', async () => {
    const s = await setup();
    const r = await s.create('Synthetic: private', '2026-12-12', '10:00', 'UTC');
    // (Reads are refused as unauthenticated; writes already by the CSRF check in front of it.)
    for (const [method, path] of [['GET', '/reminders'], ['POST', '/reminders'], ['GET', `/reminders/${r.id}`], ['PATCH', `/reminders/${r.id}`], ['POST', `/reminders/${r.id}/cancel`]] as const) {
      expect((await s.app.request(`/api/v1${path}`, { method })).status).toBe(method === 'GET' ? 401 : 403);
      expect((await s.app.request(`/api/v1${path}`, { method, headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(method === 'GET' ? 401 : 403);
    }
    // The database refuses a reminder for anyone but the bound owner.
    await expect(
      s.db.run("INSERT INTO owner_reminders (id, user_id, version, status, due_date, due_time, time_zone, created_at, updated_at) VALUES ('x', 'someone-else', 1, 'scheduled', '2027-01-01', '10:00', 'UTC', 'n', 'n')"),
    ).rejects.toThrow(/invalid_reminder|FOREIGN KEY/);
    expect((await s.get(r.id)).status).toBe('scheduled'); // untouched
  });

  it('with encryption on, the text is stored encrypted in every version and read back', async () => {
    const s = await setup({ encrypt: true });
    const r = await s.create('Synthetic: encrypted reminder', '2026-12-12', '10:00', 'UTC');
    ok(await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 1, text: 'Synthetic: encrypted, edited' }));
    const rows = await s.db.all<{ text_ct: string | null }>('SELECT text_ct FROM owner_reminder_versions WHERE reminder_id = ? ORDER BY version', [r.id]);
    expect(rows.map((x) => x.text_ct?.startsWith('enc:v1:'))).toEqual([true, true]);
    expect((await s.get(r.id)).history.map((h) => h.text)).toEqual(['Synthetic: encrypted reminder', 'Synthetic: encrypted, edited']);
    await s.tick('2026-12-12T10:00:00Z');
    expect((await s.reminderNotes('2026-12-12T10:01:00Z')).map((n) => n.about)).toEqual([{ kind: 'reminder', id: r.id, title: 'Synthetic: encrypted, edited' }]);
  });
});

describe('R6 owner reminders: delivery (exactly once, time zones, quiet hours, preferences, late, missed)', () => {
  it('sent once at its time with its text read live (never stored in the notification); rescheduling makes a new occurrence', async () => {
    const s = await setup();
    const r = await s.create('Synthetic: call the plumber', '2026-12-10', '10:00', 'Europe/London');
    const done = await s.create('Synthetic: completed early', '2026-12-10', '12:00', 'UTC');
    const gone = await s.create('Synthetic: cancelled', '2026-12-10', '12:00', 'UTC');
    ok(await s.json('POST', `/reminders/${done.id}/complete`, { expectedVersion: 1 }));
    ok(await s.json('POST', `/reminders/${gone.id}/cancel`, { expectedVersion: 1 }));
    await s.tick('2026-12-10T09:59:00Z');
    expect(await s.reminderNotes('2026-12-10T09:59:30Z')).toEqual([]);
    await s.tick('2026-12-10T10:00:00Z');
    await s.tick('2026-12-10T10:05:00Z');
    await s.tick('2026-12-10T12:30:00Z');
    const sent = await s.reminderNotes('2026-12-10T12:31:00Z', 'inbox');
    expect(sent.map((n) => [n.title, n.about, n.delivery])).toEqual([['Reminder for 10:00', { kind: 'reminder', id: r.id, title: 'Synthetic: call the plumber' }, 'immediate']]);
    expect(sent[0]!.body).toBe('You set it for 2026-12-10 10:00 (Europe/London). Its text is shown in EVIE. Complete, edit or cancel it in Tasks, Reminders.');
    expect(sent[0]!.reason).toMatch(/You set this reminder yourself/);
    // The text is nowhere in the plaintext notification, the ledger or the audit log.
    for (const sql of [
      "SELECT COUNT(*) AS n FROM notifications WHERE title || body || reason || delivery_note || dedupe_key LIKE '%plumber%'",
      "SELECT COUNT(*) AS n FROM reminder_deliveries WHERE occurrence_key || scheduled_for LIKE '%plumber%'",
      "SELECT COUNT(*) AS n FROM audit_logs WHERE metadata LIKE '%plumber%'",
    ]) expect((await s.db.first<{ n: number }>(sql))!.n, sql).toBe(0);
    expect((await s.get(r.id)).delivery).toMatchObject({ state: 'sent', late: false, notificationId: sent[0]!.id });
    expect((await s.get(done.id)).delivery.state).toBe('not_sent');
    expect((await s.get(gone.id)).delivery.state).toBe('not_sent');
    // Rescheduled after it was sent: a new occurrence, sent once at the new time.
    ok(await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 1, time: '15:00' }));
    expect((await s.get(r.id)).delivery.state).toBe('waiting');
    await s.tick('2026-12-10T15:00:00Z');
    await s.tick('2026-12-10T15:05:00Z');
    expect((await s.reminderNotes('2026-12-10T15:06:00Z')).map((n) => n.title)).toEqual(['Reminder for 15:00', 'Reminder for 10:00']);
    expect(await s.db.all('SELECT outcome, attempts, late FROM reminder_deliveries ORDER BY created_at')).toEqual([
      { outcome: 'notified', attempts: 1, late: 0 },
      { outcome: 'notified', attempts: 1, late: 0 },
    ]);
  });

  it('each reminder in its own zone: Kiritimati (UTC+14) and New York reach their time at the right UTC instant', async () => {
    const s = await setup();
    const k = await s.create('Synthetic: Kiritimati morning', '2026-12-11', '08:00', 'Pacific/Kiritimati');
    const n = await s.create('Synthetic: New York morning', '2026-12-10', '08:00', 'America/New_York');
    await s.tick('2026-12-10T12:59:00Z');
    expect(await s.reminderNotes('2026-12-10T12:59:30Z')).toEqual([]);
    await s.tick('2026-12-10T13:00:00Z');
    expect((await s.reminderNotes('2026-12-10T13:00:30Z')).map((x) => x.about?.id)).toEqual([n.id]);
    await s.tick('2026-12-10T17:59:00Z');
    await s.tick('2026-12-10T18:00:00Z');
    expect((await s.reminderNotes('2026-12-10T18:00:30Z')).map((x) => x.about?.id)).toEqual([k.id, n.id]);
    expect((await s.reminderNotes('2026-12-10T18:00:30Z')).map((x) => x.body.includes('after its time'))).toEqual([false, false]);
  });

  it('daylight saving: a skipped local time is sent when the clock jumps (not late); a repeated one is sent once', async () => {
    const s = await setup();
    const skipped = await s.create('Synthetic: in the London gap', '2027-03-28', '01:30', 'Europe/London');
    const nySkipped = await s.create('Synthetic: in the New York gap', '2027-03-14', '02:30', 'America/New_York');
    const repeated = await s.create('Synthetic: twice in London', '2027-10-31', '01:30', 'Europe/London');
    expect(new Date(zonedInstant('2027-03-28', '01:30', 'Europe/London')).toISOString()).toBe('2027-03-28T01:00:00.000Z');
    expect(new Date(zonedInstant('2027-10-31', '01:30', 'Europe/London')).toISOString()).toBe('2027-10-31T00:30:00.000Z');
    expect(new Date(zonedInstant('2027-11-07', '01:30', 'America/New_York')).toISOString()).toBe('2027-11-07T05:30:00.000Z');
    for (const t of ['2027-03-14T06:59:00Z', '2027-03-14T07:00:00Z', '2027-03-28T00:59:00Z', '2027-03-28T01:00:00Z', '2027-10-31T00:29:00Z', '2027-10-31T00:30:00Z', '2027-10-31T01:30:00Z', '2027-10-31T01:35:00Z']) await s.tick(t);
    const sent = await s.reminderNotes('2027-11-01T00:00:00Z');
    expect(sent.map((x) => [x.about?.id, x.createdAt])).toEqual([
      [repeated.id, '2027-10-31T00:30:00.000Z'],
      [skipped.id, '2027-03-28T01:00:00.000Z'],
      [nySkipped.id, '2027-03-14T07:00:00.000Z'],
    ]);
    expect(sent.some((x) => x.body.includes('after its time'))).toBe(false);
  });

  it('quiet hours hold it until they end (kept in history meanwhile); the life category turned off keeps it in history only', async () => {
    const s = await setup();
    await s.prefs({}, { quietHours: { start: '22:00', end: '07:00', timeZone: 'Europe/London' } });
    const night = await s.create('Synthetic: late call', '2026-12-10', '23:30', 'Europe/London');
    await s.tick('2026-12-10T23:30:00Z');
    expect(await s.reminderNotes('2026-12-10T23:31:00Z', 'inbox')).toEqual([]);
    const held = await s.reminderNotes('2026-12-10T23:31:00Z');
    expect(held.map((x) => [x.about?.id, x.delivery, x.deliverAt])).toEqual([[night.id, 'quiet_hours', '2026-12-11T07:00:00.000Z']]);
    expect((await s.reminderNotes('2026-12-11T07:00:00Z', 'inbox')).map((x) => x.about?.id)).toEqual([night.id]);
    // The life category off: kept in history only, still exactly once.
    const current = (await s.json('GET', '/notifications/preferences')).body!['preferences'];
    ok(await s.json('PUT', '/notifications/preferences', { ...current, categories: { ...current.categories, life: { enabled: false, minimumPriority: 'low' } } }));
    const hidden = await s.create('Synthetic: hidden by preference', '2026-12-11', '12:00', 'UTC');
    await s.tick('2026-12-11T12:00:00Z');
    await s.tick('2026-12-11T12:05:00Z');
    const kept = (await s.reminderNotes('2026-12-11T12:06:00Z')).filter((x) => x.about?.id === hidden.id);
    expect(kept.map((x) => [x.delivery, x.visible])).toEqual([['preference', false]]);
  });

  it('late when EVIE did not check at the time (said so); more than 7 days late it is recorded as missed, never sent', async () => {
    const s = await setup();
    const late = await s.create('Synthetic: three hours late', '2026-12-11', '10:00', 'UTC');
    await s.tick('2026-12-11T13:00:00Z');
    const [n] = await s.reminderNotes('2026-12-11T13:01:00Z');
    expect(n!.body).toContain('Sent at 2026-12-11 13:00, 3 hours after its time: EVIE did not check then (its server was not running, or a check failed).');
    expect((await s.get(late.id)).delivery).toMatchObject({ state: 'sent', late: true });
    const missed = await s.create('Synthetic: long missed', '2026-12-12', '08:00', 'UTC');
    await s.tick('2026-12-19T08:01:00Z'); // 7 days and 1 minute later
    expect((await s.reminderNotes('2026-12-19T08:02:00Z')).map((x) => x.about?.id)).toEqual([late.id]);
    expect((await s.get(missed.id)).delivery).toMatchObject({ state: 'missed', notificationId: null });
    await s.tick('2026-12-19T09:00:00Z');
    expect((await s.reminderNotes('2026-12-19T09:01:00Z')).length).toBe(1); // a missed one is final
    expect((await s.db.first<{ outcome: string }>('SELECT outcome FROM reminder_deliveries WHERE reminder_id = ?', [missed.id]))!.outcome).toBe('stale');
  });
});

describe('R6 scheduler reliability (controlled clock, synthetic data)', () => {
  it('long-running: three simulated days of 5-minute ticks with a restart send each reminder and review once, at its time', async () => {
    const s = await setup();
    await s.prefs({ dailyReview: '20:00', timeZone: 'Europe/London' }, { quietHours: { start: '22:00', end: '07:00', timeZone: 'Europe/London' } });
    const noon = await s.create('Synthetic: noon', '2026-12-10', '12:00', 'UTC');
    const night = await s.create('Synthetic: night', '2026-12-10', '23:00', 'Europe/London');
    const east = await s.create('Synthetic: Kiritimati', '2026-12-11', '08:00', 'Pacific/Kiritimati');
    const offTick = await s.create('Synthetic: New York, off the tick', '2026-12-12', '09:07', 'America/New_York');
    const down = await s.create('Synthetic: while the server is down', '2026-12-12', '13:00', 'UTC');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: Date.parse('2026-12-10T09:00:00.000Z') });
    let pending: Promise<unknown> = Promise.resolve();
    const start = () =>
      startProactiveScheduler({
        intervalMs: 5 * MIN,
        firstDelayMs: 5_000,
        logger: createLogger({ level: 'silent' }),
        run: async () => {
          pending = backgroundTick(s.deps(), new Date());
          await pending;
        },
      });
    const runFor = async (scheduler: ReturnType<typeof start>, ms: number) => {
      for (let t = 0; t < ms; t += 5 * MIN) {
        await vi.advanceTimersByTimeAsync(5 * MIN);
        await pending;
      }
      return scheduler.stats();
    };
    let scheduler = start();
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    const before = await runFor(scheduler, 51 * 60 * MIN); // to 2026-12-12T12:00Z
    scheduler.stop(); // the server stops ...
    await vi.advanceTimersByTimeAsync(90 * MIN); // ... for 90 minutes, 12:00 to 13:30 (nothing runs) ...
    scheduler = start(); // ... and starts again: the first tick catches up
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    const after = await runFor(scheduler, 20 * 60 * MIN);
    scheduler.stop();
    vi.useRealTimers();

    expect(before).toMatchObject({ failed: 0, timedOut: 0 });
    expect(after).toMatchObject({ failed: 0, timedOut: 0 });
    const all = await s.notes('2026-12-13T12:00:00Z');
    const reminders = all.filter((n) => n.source.signal === 'reminder.due');
    const sentAt = Object.fromEntries(reminders.map((n) => [n.about!.id, [n.createdAt.slice(0, 16), n.delivery, n.deliverAt.slice(0, 16), n.body.includes('after its time')]]));
    expect(sentAt).toEqual({
      [noon.id]: ['2026-12-10T12:00', 'immediate', '2026-12-10T12:00', false],
      [night.id]: ['2026-12-10T23:00', 'quiet_hours', '2026-12-11T07:00', false],
      [east.id]: ['2026-12-10T18:00', 'immediate', '2026-12-10T18:00', false],
      [offTick.id]: ['2026-12-12T14:10', 'immediate', '2026-12-12T14:10', false], // first tick after 14:07Z, 3 minutes: not late
      [down.id]: ['2026-12-12T13:30', 'immediate', '2026-12-12T13:30', true], // the restart's first tick: 30 minutes late, said so
    });
    expect(reminders.length).toBe(5);
    // The daily review reminder: once a day at 20:00 London, three days.
    expect(all.filter((n) => n.source.signal === 'review.daily').map((n) => n.createdAt.slice(0, 16)).sort()).toEqual(['2026-12-10T20:00', '2026-12-11T20:00', '2026-12-12T20:00']);
    expect(await s.db.all("SELECT outcome, attempts, COUNT(*) AS n FROM reminder_deliveries GROUP BY outcome, attempts")).toEqual([{ outcome: 'notified', attempts: 1, n: 5 }]);
    expect((await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM notifications'))!.n).toBe(8);
  });

  it('a failed run is recorded and retried at the next tick; a crashed claim is taken over after 10 minutes; concurrent ticks send once', async () => {
    const s = await setup();
    const r = await s.create('Synthetic: survives a failure', '2026-12-10', '10:00', 'UTC');
    let failNext = true;
    const flaky: Database = {
      driver: s.db.driver,
      all: (sql, params) => s.db.all(sql, params),
      first: (sql, params) => s.db.first(sql, params),
      batch: (statements) => s.db.batch(statements),
      ping: () => s.db.ping(),
      run: (sql, params) => {
        if (failNext && sql.includes('INSERT INTO notifications')) {
          failNext = false;
          return Promise.reject(new Error('synthetic disk error'));
        }
        return s.db.run(sql, params);
      },
    };
    await s.tick('2026-12-10T10:00:00Z', flaky);
    expect(await s.reminderNotes('2026-12-10T10:01:00Z')).toEqual([]);
    expect(await s.db.first('SELECT outcome, attempts FROM reminder_deliveries')).toEqual({ outcome: 'failed', attempts: 1 });
    expect((await s.db.first<{ error: string | null }>('SELECT error FROM proactive_runs'))!.error).toMatch(/will be retried/);
    s.clock.advance(Date.parse('2026-12-10T10:00:30Z') - s.clock.now().getTime()); // the API's clock to the same moment
    expect((await s.get(r.id)).delivery.state).toBe('due');
    await s.tick('2026-12-10T10:05:00Z', flaky);
    expect((await s.reminderNotes('2026-12-10T10:06:00Z')).length).toBe(1);
    expect(await s.db.first('SELECT outcome, attempts, late FROM reminder_deliveries')).toEqual({ outcome: 'notified', attempts: 2, late: 0 });
    expect((await s.db.first<{ error: string | null }>('SELECT error FROM proactive_runs'))!.error).toBeNull();

    // A run that crashed after claiming (the process died): another run leaves a fresh claim alone, takes it over after
    // 10 minutes, and says it is late.
    const c = await s.create('Synthetic: crash', '2026-12-10', '11:00', 'UTC');
    await s.db.run(
      "INSERT INTO reminder_deliveries (id, user_id, reminder_id, occurrence_key, scheduled_for, outcome, late, attempts, created_at, updated_at) VALUES ('crash', ?, ?, ?, '2026-12-10 11:00 UTC', 'claimed', 0, 1, '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z')",
      [s.userId, c.id, `reminder.due:${c.id}:2026-12-10T11:00@UTC`],
    );
    await s.tick('2026-12-10T11:05:00Z');
    expect((await s.reminderNotes('2026-12-10T11:06:00Z')).length).toBe(1);
    await s.tick('2026-12-10T11:16:00Z');
    expect((await s.reminderNotes('2026-12-10T11:17:00Z')).length).toBe(2);
    expect(await s.db.first("SELECT outcome, attempts, late FROM reminder_deliveries WHERE id = 'crash'")).toEqual({ outcome: 'notified', attempts: 2, late: 1 });
    // Concurrent ticks (two schedulers, or a tick and the owner opening notifications): once.
    await s.create('Synthetic: concurrent', '2026-12-10', '12:00', 'UTC');
    await Promise.all([s.tick('2026-12-10T12:00:00Z'), s.tick('2026-12-10T12:00:00Z'), s.json('GET', '/notifications')]);
    expect((await s.reminderNotes('2026-12-10T12:01:00Z')).length).toBe(3);
    await expect(s.db.run("UPDATE reminder_deliveries SET outcome = 'claimed' WHERE id = 'crash'")).rejects.toThrow(/proactive_event_final/);
    await expect(s.db.run('DELETE FROM reminder_deliveries')).rejects.toThrow(/append_only/);
  });

  it('quiet-hour boundaries: on the minute, across midnight, and at the real instant on nights the clocks change', async () => {
    const q = { start: '22:00', end: '07:00', timeZone: 'Europe/London' };
    const until = (iso: string, quiet = q) => quietUntil(at(iso), quiet)?.toISOString() ?? null;
    expect(until('2026-12-10T21:59:59Z')).toBeNull();
    expect(until('2026-12-10T22:00:00Z')).toBe('2026-12-11T07:00:00.000Z');
    expect(until('2026-12-11T00:30:00Z')).toBe('2026-12-11T07:00:00.000Z');
    expect(until('2026-12-11T06:59:59Z')).toBe('2026-12-11T07:00:00.000Z');
    expect(until('2026-12-11T07:00:00Z')).toBeNull();
    // Clocks forward (28 March 2027, 01:00 GMT to 02:00 BST): the night ends at 07:00 BST, which is 06:00Z.
    expect(until('2027-03-27T23:00:00Z')).toBe('2027-03-28T06:00:00.000Z');
    expect(until('2027-03-28T05:59:00Z')).toBe('2027-03-28T06:00:00.000Z');
    expect(until('2027-03-28T06:00:00Z')).toBeNull();
    // Clocks back (31 October 2027, 02:00 BST to 01:00 GMT): the night ends at 07:00 GMT, which is 07:00Z.
    expect(until('2027-10-30T22:00:00Z')).toBe('2027-10-31T07:00:00.000Z');
    expect(until('2027-10-31T06:30:00Z')).toBe('2027-10-31T07:00:00.000Z');
    // A daytime window in a half-hour zone, and an empty one.
    expect(until('2026-12-10T07:45:00Z', { start: '13:00', end: '14:00', timeZone: 'Asia/Kolkata' })).toBe('2026-12-10T08:30:00.000Z');
    expect(until('2026-12-10T07:45:00Z', { start: '13:00', end: '13:00', timeZone: 'Asia/Kolkata' })).toBeNull();

    // Reminders exactly at the edges: at the start of quiet hours it is held; at their end it is shown at once.
    const s = await setup();
    await s.prefs({}, { quietHours: q });
    const atStart = await s.create('Synthetic: at the start of quiet hours', '2026-12-10', '22:00', 'Europe/London');
    const atEnd = await s.create('Synthetic: at the end of quiet hours', '2026-12-11', '07:00', 'Europe/London');
    await s.tick('2026-12-10T22:00:00Z');
    await s.tick('2026-12-11T07:00:00Z');
    const byId = Object.fromEntries((await s.reminderNotes('2026-12-11T07:00:30Z')).map((n) => [n.about!.id, [n.delivery, n.deliverAt]]));
    expect(byId).toEqual({ [atStart.id]: ['quiet_hours', '2026-12-11T07:00:00.000Z'], [atEnd.id]: ['immediate', '2026-12-11T07:00:00.000Z'] });
  });

  it('an interrupted (hung) tick is given up on so later ticks run; a failing tick never stops the scheduler', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let calls = 0;
    const scheduler = startProactiveScheduler({
      intervalMs: 5 * MIN,
      firstDelayMs: 1_000,
      maxRunMs: 7 * MIN,
      logger: createLogger({ level: 'silent' }),
      run: () => {
        calls++;
        if (calls === 1) return new Promise<void>(() => undefined); // hangs for ever
        if (calls === 2) return Promise.reject(new Error('synthetic failure'));
        return Promise.resolve();
      },
    });
    await vi.advanceTimersByTimeAsync(1_000); // tick 1 starts and hangs
    await vi.advanceTimersByTimeAsync(5 * MIN); // tick at 5 min: skipped (still busy)
    expect(scheduler.stats()).toMatchObject({ ticks: 1, skippedBusy: 1, running: true });
    await vi.advanceTimersByTimeAsync(3 * MIN); // 8 min: given up on at 7 min 1 s
    expect(scheduler.stats()).toMatchObject({ timedOut: 1, running: false });
    await vi.advanceTimersByTimeAsync(2 * MIN); // 10 min: tick 2 fails
    await vi.advanceTimersByTimeAsync(5 * MIN); // 15 min: tick 3 completes
    expect(scheduler.stats()).toMatchObject({ ticks: 3, failed: 1, completed: 1, timedOut: 1, skippedBusy: 1 });
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(calls).toBe(3);
  });
});

describe('R6 scheduled source checks', () => {
  it('off by default; at most hourly, backing off while failing; outage and recovery recorded once; never when switched off, expired or disconnected; no content', async () => {
    const s = await setup();
    ok(await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true }));
    ok(await s.json('POST', '/integrations/mock_calendar/connect'));
    const provider = providerOf('mock_calendar')!;
    const contentSpy = vi.spyOn(provider, 'fetch');
    const checkSpy = vi.spyOn(provider, 'check');
    const conn = () => s.db.first<{ status: string; last_checked_at: string | null; failure_code: string | null; consecutive_failures: number }>("SELECT status, last_checked_at, failure_code, consecutive_failures FROM integration_connections WHERE provider = 'mock_calendar' ORDER BY rowid DESC LIMIT 1");
    const signals = async (iso: string) => (await s.notes(iso)).map((n) => n.source.signal).sort();
    try {
      expect((await s.tick('2026-12-10T12:00:00Z')).health).toEqual({ checked: [], skipped: [{ provider: null, reason: 'off' }] });
      expect(checkSpy).not.toHaveBeenCalled();
      await s.prefs({ healthChecks: true });
      expect((await s.tick('2026-12-10T09:30:00Z')).health!.skipped).toEqual([{ provider: 'mock_calendar', reason: 'recent' }]); // within an hour of connecting
      expect((await s.tick('2026-12-10T10:01:00Z')).health!.checked).toEqual([{ provider: 'mock_calendar', state: 'ok' }]);
      expect((await conn())!.last_checked_at).toBe('2026-12-10T10:01:00.000Z');
      expect((await s.tick('2026-12-10T10:30:00Z')).health!.skipped[0]!.reason).toBe('recent');
      // Outage: recorded as a failure (never as healthy), told once; checks back off (2 hours, then 4).
      ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'outage' }));
      expect((await s.tick('2026-12-10T11:02:00Z')).health!.checked).toEqual([{ provider: 'mock_calendar', state: 'unavailable' }]);
      expect(await conn()).toMatchObject({ status: 'connected', failure_code: 'unreachable', consecutive_failures: 1, last_checked_at: '2026-12-10T10:01:00.000Z' });
      expect((await s.tick('2026-12-10T13:01:00Z')).health!.skipped[0]!.reason).toBe('recent');
      expect((await s.tick('2026-12-10T13:03:00Z')).health!.checked[0]!.state).toBe('unavailable');
      expect((await s.tick('2026-12-10T17:02:00Z')).health!.skipped[0]!.reason).toBe('recent');
      expect([0, 1, 2, 3, 9].map(healthCheckIntervalMinutes)).toEqual([60, 120, 240, 360, 360]);
      ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'restore' }));
      expect((await s.tick('2026-12-10T17:04:00Z')).health!.checked[0]!.state).toBe('ok');
      expect(await conn()).toMatchObject({ failure_code: null, consecutive_failures: 0 });
      expect(await signals('2026-12-10T17:05:00Z')).toEqual(['connection.recovered', 'connection.unavailable']);
      expect((await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'integration.unavailable'"))!.n).toBe(2);
      // The emergency switch off: nothing is contacted.
      const calls = checkSpy.mock.calls.length;
      ok(await s.json('PUT', '/security/switches', { name: 'integrations', enabled: false }));
      expect((await s.tick('2026-12-10T19:00:00Z')).health).toEqual({ checked: [], skipped: [{ provider: null, reason: 'switch_off' }] });
      ok(await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true }));
      // The credential expires at the service: recorded as expired (told once), then no more checks until reconnected.
      ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'expire' }));
      expect((await s.tick('2026-12-10T19:05:00Z')).health!.checked).toEqual([{ provider: 'mock_calendar', state: 'expired' }]);
      expect((await s.tick('2026-12-11T09:00:00Z')).health).toEqual({ checked: [], skipped: [] });
      // Disconnected (revoked): never contacted again.
      ok(await s.json('POST', '/integrations/mock_calendar/disconnect'));
      expect((await s.tick('2026-12-12T09:00:00Z')).health).toEqual({ checked: [], skipped: [] });
      expect(checkSpy.mock.calls.length).toBe(calls + 1);
      expect(await signals('2026-12-12T09:01:00Z')).toEqual(['connection.expired', 'connection.recovered', 'connection.unavailable']);
      // Availability only: no records were read or imported.
      expect(contentSpy).not.toHaveBeenCalled();
      expect((await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM integration_records'))!.n).toBe(0);
      // This test server has no in-process scheduler, so the status says scheduled checks are not running.
      expect((await s.json('GET', '/notifications/proactive')).body!['healthChecks']).toEqual({ enabled: false, minIntervalMinutes: 60, maxIntervalMinutes: 360 });
    } finally {
      ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'restore' }));
      contentSpy.mockRestore();
      checkSpy.mockRestore();
    }
  });
});
