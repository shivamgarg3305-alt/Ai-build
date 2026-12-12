// F8: notification intelligence. In-app only (no push service). Prioritisation with reasons, quiet hours, owner
// preferences, duplicate suppression, history, read / unread, snooze, dismissal, source and provenance.
import { errorResponseSchema, notificationPreferencesResponseSchema, notificationsResponseSchema, type NotificationPreferences } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { DEFAULT_PREFERENCES, decideDelivery, notify, prioritise, quietUntil, type Signal } from '../src/notifications/service';
import { client, createTestApp, registerOwner } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z'); // 12:00 in London (GMT in December)
const MIN = 60_000;
const HOUR = 60 * MIN;

async function setup() {
  let t = START;
  const clock = { now: () => new Date(t), set: (iso: string) => void (t = Date.parse(iso)), advance: (ms: number) => void (t += ms) };
  const ctx = createTestApp({ overrides: { now: clock.now } });
  const api = client(ctx.app, await registerOwner(ctx.app));
  const userId = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const raise = (signal: Signal) => notify({ db: ctx.db, userId, now: clock.now() }, signal);
  const inbox = async (view: 'inbox' | 'history' = 'inbox') => notificationsResponseSchema.parse(await (await api('GET', `/notifications?view=${view}`)).json());
  const setPrefs = async (prefs: NotificationPreferences) => api('PUT', '/notifications/preferences', prefs);
  return { ...ctx, clock, api, userId, raise, inbox, setPrefs };
}

const expired = (ref = 'conn-1'): Signal => ({ signal: 'connection.expired', ref, providerLabel: 'Mock calendar (synthetic)' });
const withCategory = (category: keyof NotificationPreferences['categories'], value: { enabled: boolean; minimumPriority: 'low' | 'normal' | 'high' | 'urgent' }): NotificationPreferences => ({
  ...DEFAULT_PREFERENCES,
  categories: { ...DEFAULT_PREFERENCES.categories, [category]: value },
});

describe('F8 prioritisation', () => {
  it('gives each signal a fixed category, priority and a plain reason; the caller never chooses the priority', () => {
    const table = (['connection.invalid', 'connection.expired', 'content.quarantined', 'audit.integrity_failed'] as const).map((signal) => {
      const p = prioritise({ signal, ref: 'x', providerLabel: 'P', count: 1 } as Signal);
      expect(p.reason.length).toBeGreaterThan(20);
      return [signal, p.category, p.priority];
    });
    expect(table).toEqual([
      ['connection.invalid', 'integration', 'high'],
      ['connection.expired', 'integration', 'normal'],
      ['content.quarantined', 'integration', 'normal'],
      ['audit.integrity_failed', 'security', 'urgent'],
    ]);
    expect(prioritise({ signal: 'system.notice', ref: null, title: 't', body: 'b' })).toMatchObject({ priority: 'low', reason: 'Informational only. No action is needed.' });
  });

  it('orders the inbox by priority, then time, and shows the reason and source of each', async () => {
    const s = await setup();
    await s.raise({ signal: 'system.notice', ref: 'n1', title: 'Synthetic notice', body: 'For testing.' });
    s.clock.advance(MIN);
    await s.raise(expired());
    s.clock.advance(MIN);
    await s.raise({ signal: 'connection.invalid', ref: 'conn-2', providerLabel: 'Mock notes (synthetic)' });
    const { notifications, unread } = await s.inbox();
    expect(notifications.map((n) => [n.priority, n.source.signal, n.source.type, n.source.ref])).toEqual([
      ['high', 'connection.invalid', 'integration', 'conn-2'],
      ['normal', 'connection.expired', 'integration', 'conn-1'],
      ['low', 'system.notice', 'system', 'n1'],
    ]);
    expect(unread).toBe(3);
    expect(notifications[0]!.reason).toMatch(/rejected EVIE's access/);
    expect(notifications[0]!.deliveryNote).toBe('Shown at once.');
  });
});

describe('F8 duplicate suppression', () => {
  it('counts a repeat within 24 hours on the existing notification, keeps its state, and starts a new one after the window', async () => {
    const s = await setup();
    const first = await s.raise(expired());
    expect(first.created).toBe(true);
    expect((await s.api('POST', `/notifications/${first.id}/dismiss`)).status).toBe(200);
    s.clock.advance(3 * HOUR);
    const again = await s.raise(expired());
    expect(again).toEqual({ id: first.id, created: false });
    const history = (await s.inbox('history')).notifications;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ occurrences: 2, dismissed: true, visible: false, lastOccurredAt: new Date(START + 3 * HOUR).toISOString() });
    expect((await s.inbox()).notifications).toEqual([]); // a dismissed notification is never re-surfaced by a repeat
    await s.raise(expired('conn-other')); // a different source is not a duplicate
    s.clock.advance(25 * HOUR);
    expect((await s.raise(expired())).created).toBe(true);
    expect((await s.inbox('history')).notifications).toHaveLength(3);
  });

  it('lets concurrent duplicates create only one notification', async () => {
    const s = await setup();
    const results = await Promise.all(Array.from({ length: 8 }, () => s.raise(expired())));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect((await s.inbox('history')).notifications[0]!.occurrences).toBe(8);
  });
});

describe('F8 quiet hours and preferences', () => {
  it('holds everything but urgent during quiet hours (in the owner\'s time zone) and shows it when they end', async () => {
    const s = await setup();
    expect((await s.setPrefs({ ...DEFAULT_PREFERENCES, quietHours: { start: '22:00', end: '07:00', timeZone: 'Europe/London' } })).status).toBe(200);
    s.clock.set('2026-12-03T23:30:00.000Z');
    await s.raise(expired());
    await s.raise({ signal: 'audit.integrity_failed', ref: null });
    let inbox = await s.inbox();
    expect(inbox.notifications.map((n) => [n.priority, n.delivery, n.deliveryNote])).toEqual([['urgent', 'immediate', 'Shown during your quiet hours because it is urgent.']]);
    const held = (await s.inbox('history')).notifications.find((n) => n.priority === 'normal')!;
    expect(held).toMatchObject({ delivery: 'quiet_hours', visible: false, deliverAt: '2026-12-04T07:00:00.000Z' });
    s.clock.set('2026-12-04T07:00:00.000Z');
    inbox = await s.inbox();
    expect(inbox.notifications.map((n) => n.priority)).toEqual(['urgent', 'normal']);
  });

  it('computes quiet hours in the given time zone, across midnight, and not at all when start equals end', () => {
    const quiet = { start: '22:00', end: '07:00', timeZone: 'America/New_York' };
    // 2026-12-04T02:30Z is 21:30 in New York (EST): not quiet yet. 03:30Z is 22:30: quiet until 07:00 EST = 12:00Z.
    expect(quietUntil(new Date('2026-12-04T02:30:00.000Z'), quiet)).toBeNull();
    expect(quietUntil(new Date('2026-12-04T03:30:00.000Z'), quiet)?.toISOString()).toBe('2026-12-04T12:00:00.000Z');
    expect(quietUntil(new Date('2026-12-04T11:59:00.000Z'), quiet)?.toISOString()).toBe('2026-12-04T12:00:00.000Z');
    expect(quietUntil(new Date('2026-12-04T12:00:00.000Z'), quiet)).toBeNull();
    expect(quietUntil(new Date('2026-12-04T13:00:00.000Z'), { start: '13:00', end: '15:00', timeZone: 'UTC' })?.toISOString()).toBe('2026-12-04T15:00:00.000Z');
    expect(quietUntil(new Date('2026-12-04T13:00:00.000Z'), { start: '09:00', end: '09:00', timeZone: 'UTC' })).toBeNull();
  });

  it('keeps notifications the owner chose not to see in history only, but always shows high-priority security', async () => {
    const s = await setup();
    expect((await s.setPrefs(withCategory('integration', { enabled: false, minimumPriority: 'low' }))).status).toBe(200);
    await s.raise(expired());
    const hidden = (await s.inbox('history')).notifications[0]!;
    expect(hidden).toMatchObject({ delivery: 'preference', visible: false, deliveryNote: 'Kept in history only: you turned integration notifications off.' });
    expect((await s.inbox()).notifications).toEqual([]);

    await s.setPrefs(withCategory('integration', { enabled: true, minimumPriority: 'high' }));
    await s.raise(expired('conn-2'));
    await s.raise({ signal: 'connection.invalid', ref: 'conn-3', providerLabel: 'P' });
    expect((await s.inbox()).notifications.map((n) => n.priority)).toEqual(['high']);

    const securityOff = withCategory('security', { enabled: false, minimumPriority: 'urgent' });
    expect(decideDelivery('security', 'urgent', securityOff, new Date(START))).toMatchObject({ delivery: 'immediate' });
    expect(decideDelivery('security', 'high', securityOff, new Date(START)).note).toMatch(/always shown/);
    expect(decideDelivery('security', 'normal', securityOff, new Date(START)).delivery).toBe('preference');
  });

  it('validates preferences strictly (time zone, times, unknown fields) and audits each change', async () => {
    const s = await setup();
    const prefs = notificationPreferencesResponseSchema.parse(await (await s.api('GET', '/notifications/preferences')).json());
    expect(prefs).toEqual({ preferences: DEFAULT_PREFERENCES, version: 0 });
    for (const bad of [
      { ...DEFAULT_PREFERENCES, quietHours: { start: '22:00', end: '07:00', timeZone: 'Mars/Olympus_Mons' } },
      { ...DEFAULT_PREFERENCES, quietHours: { start: '24:00', end: '07:00', timeZone: 'UTC' } },
      { ...DEFAULT_PREFERENCES, priorityOverride: 'urgent' },
      { quietHours: null, categories: { security: { enabled: true, minimumPriority: 'low' } } },
    ]) {
      const res = await s.api('PUT', '/notifications/preferences', bad);
      expect(res.status).toBe(400);
      expect(errorResponseSchema.parse(await res.json()).error.code).toBe('validation_error');
    }
    expect((await s.setPrefs({ ...DEFAULT_PREFERENCES, quietHours: { start: '21:30', end: '06:45', timeZone: 'Asia/Kolkata' } })).status).toBe(200);
    expect(notificationPreferencesResponseSchema.parse(await (await s.api('GET', '/notifications/preferences')).json()).version).toBe(1);
    const audit = await s.db.all<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'notification.preferences_changed'");
    expect(audit.map((a) => JSON.parse(a.metadata))).toEqual([{ quietHours: true, hiddenCategories: [], proactive: ['approvals', 'sourceAvailability'] }]); // R6: the proactive rules on (names only; defaults)
    expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
  });
});

describe('F8 read state, snooze, dismissal and history', () => {
  it('marks read and unread, snoozes until a time, dismisses, and keeps everything in history', async () => {
    const s = await setup();
    const { id } = await s.raise(expired());
    const read = await s.api('POST', `/notifications/${id}/read`);
    expect(((await read.json()) as { notification: { read: boolean } }).notification.read).toBe(true);
    expect((await s.inbox()).unread).toBe(0);
    await s.api('POST', `/notifications/${id}/unread`);
    expect((await s.inbox()).unread).toBe(1);

    expect((await s.api('POST', `/notifications/${id}/snooze`, { minutes: 60 })).status).toBe(200);
    expect((await s.inbox()).notifications).toEqual([]);
    expect((await s.api('POST', `/notifications/${id}/snooze`, { minutes: 1 })).status).toBe(400); // at least 5 minutes
    s.clock.advance(61 * MIN);
    expect((await s.inbox()).notifications.map((n) => n.id)).toEqual([id]);

    await s.api('POST', `/notifications/${id}/dismiss`);
    expect((await s.inbox()).notifications).toEqual([]);
    expect((await s.inbox('history')).notifications.map((n) => [n.id, n.dismissed])).toEqual([[id, true]]);
    expect((await s.api('POST', '/notifications/not-an-id/read')).status).toBe(404);
  });

  it('never lets a notification\'s content, reason or source be rewritten, nor history be deleted', async () => {
    const s = await setup();
    const { id } = await s.raise(expired());
    for (const change of ["priority = 'urgent'", "reason = 'x'", "title = 'x'", "source_ref = 'x'", "deliver_at = '2000-01-01'", 'occurrences = 0']) {
      await expect(s.db.run(`UPDATE notifications SET ${change} WHERE id = ?`, [id])).rejects.toThrow(/notification_history|CHECK/);
    }
    await expect(s.db.run('DELETE FROM notifications')).rejects.toThrow(/append_only/);
  });

  it('offers no way for a client to create a notification, and is owner-only', async () => {
    const s = await setup();
    expect((await s.api('POST', '/notifications', { title: 'Act now!', priority: 'urgent' })).status).toBe(404);
    expect((await s.app.request('/api/v1/notifications')).status).toBe(401);
  });
});
