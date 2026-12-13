// R6 web: browser notifications (permission only on the owner's action; only new notifications; title and short line
// only) and owner reminders (the owner's words, versions kept). Synthetic data; fetch is stubbed.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_HEADER, DEFAULT_PROACTIVE, NOTIFICATION_CATEGORIES, type NotificationInfo, type Reminder } from '@assistant/shared';
import { browserNotificationState, createBrowserNotifier, requestBrowserPermission, showInBrowser } from '../lib/browser-notifications';
import { BrowserNotifier } from './BrowserNotifier';
import { NotificationPreferencesForm } from './NotificationsCard';
import { RemindersPanel } from './RemindersPanel';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const note = (id: string, extra: Partial<NotificationInfo> = {}): NotificationInfo => ({
  id,
  category: 'life',
  priority: 'normal',
  title: 'Reminder for 10:00',
  body: 'You set it for 2026-12-10 10:00 (UTC).',
  reason: 'You set this reminder yourself.',
  delivery: 'immediate',
  deliveryNote: 'Shown at once.',
  source: { type: 'life', ref: 'r1', signal: 'reminder.due' },
  about: { kind: 'reminder', id: 'r1', title: 'Synthetic: private words' },
  occurrences: 1,
  visible: true,
  read: false,
  snoozedUntil: null,
  dismissed: false,
  deliverAt: '2026-12-10T10:00:00.000Z',
  createdAt: '2026-12-10T10:00:00.000Z',
  lastOccurredAt: '2026-12-10T10:00:00.000Z',
  ...extra,
});

type FakeNotification = { permission: NotificationPermission; requestPermission: () => Promise<NotificationPermission> } & (new (title: string, options?: NotificationOptions) => Notification);

function fakeNotification(permission: NotificationPermission, answer: NotificationPermission = permission) {
  const shown: { title: string; options?: NotificationOptions }[] = [];
  const N = vi.fn(function (this: { onclick: (() => void) | null; close: () => void }, title: string, options?: NotificationOptions) {
    shown.push({ title, ...(options ? { options } : {}) });
    this.onclick = null;
    this.close = () => undefined;
  }) as unknown as FakeNotification;
  const requestPermission = vi.fn<() => Promise<NotificationPermission>>(async () => {
    N.permission = answer;
    return answer;
  });
  N.permission = permission;
  N.requestPermission = requestPermission;
  return { N: N as FakeNotification & { requestPermission: typeof requestPermission }, shown };
}

describe('R6 browser notifications: the library', () => {
  it('reports what the browser can do without asking; asks only when called, and only once a question is possible', async () => {
    expect(browserNotificationState({})).toBe('unsupported');
    expect(browserNotificationState({ Notification: fakeNotification('default').N, isSecureContext: false })).toBe('insecure');
    for (const p of ['default', 'granted', 'denied'] as const) expect(browserNotificationState({ Notification: fakeNotification(p).N, isSecureContext: true })).toBe(p);
    const denied = fakeNotification('denied');
    expect(await requestBrowserPermission({ Notification: denied.N, isSecureContext: true })).toBe('denied');
    expect(denied.N.requestPermission).not.toHaveBeenCalled(); // a denial cannot be asked again
    const asked = fakeNotification('default', 'granted');
    expect(await requestBrowserPermission({ Notification: asked.N, isSecureContext: true })).toBe('granted');
    expect(asked.N.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('shows the title and short line only (no reminder text), through the service worker when there is one', async () => {
    const direct = fakeNotification('granted');
    expect(await showInBrowser(note('n1'), () => undefined, { Notification: direct.N, isSecureContext: true })).toBe(true);
    expect(direct.shown).toEqual([{ title: 'Reminder for 10:00', options: { body: 'You set it for 2026-12-10 10:00 (UTC).', tag: 'evie-n1', icon: '/icons/icon-192.png' } }]);
    expect(JSON.stringify(direct.shown)).not.toContain('private words');
    const showNotification = vi.fn(async () => undefined);
    const viaWorker = fakeNotification('granted');
    const scope = { Notification: viaWorker.N, isSecureContext: true, navigator: { serviceWorker: { getRegistration: async () => ({ showNotification }) as unknown as ServiceWorkerRegistration } } };
    expect(await showInBrowser(note('n2'), () => undefined, scope)).toBe(true);
    expect(showNotification).toHaveBeenCalledWith('Reminder for 10:00', { body: 'You set it for 2026-12-10 10:00 (UTC).', tag: 'evie-n2', icon: '/icons/icon-192.png' });
    expect(viaWorker.shown).toEqual([]);
    // Not allowed: nothing is shown.
    const no = fakeNotification('default');
    expect(await showInBrowser(note('n3'), () => undefined, { Notification: no.N, isSecureContext: true })).toBe(false);
    expect(no.shown).toEqual([]);
  });

  it('the first check only remembers what is there; later checks show each new, unread, visible notification once; failures are retried', async () => {
    let inbox: NotificationInfo[] = [note('old')];
    let fail = false;
    const show = vi.fn(async () => true);
    const notifier = createBrowserNotifier({
      fetchInbox: async () => {
        if (fail) throw new Error('offline');
        return inbox;
      },
      show,
    });
    expect(await notifier.check()).toBe(0);
    inbox = [note('new'), note('old'), note('read', { read: true }), note('held', { visible: false })];
    expect(await notifier.check()).toBe(1);
    expect(show.mock.calls.map((c) => (c as unknown as [NotificationInfo])[0].id)).toEqual(['new']);
    expect(await notifier.check()).toBe(0); // never twice
    fail = true;
    expect(await notifier.check()).toBe(0);
    fail = false;
    inbox = [note('later'), ...inbox];
    expect(await notifier.check()).toBe(1);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it('the notifier makes no request at all without the browser\'s permission', async () => {
    const fetch = vi.fn(async () => json({}));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('Notification', fakeNotification('default').N);
    render(
      <MemoryRouter>
        <BrowserNotifier />
      </MemoryRouter>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('R6 browser notifications: the settings', () => {
  const preferences = { quietHours: null, proactive: DEFAULT_PROACTIVE, categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, { enabled: true, minimumPriority: 'low' }])) };
  const stubApi = () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init ? { init } : {}) });
      return url.endsWith('/notifications/proactive')
        ? json({ scheduler: { mode: 'on_request_only', intervalMinutes: 0 }, lastRun: null, channels: { inApp: 'working', browser: 'while_open', webPush: 'blocked', android: 'blocked' }, healthChecks: { enabled: false, minIntervalMinutes: 60, maxIntervalMinutes: 360 }, timeZone: 'UTC' })
        : json({ preferences, version: 1 });
    }));
    return calls;
  };

  it('unsupported: explained, nothing to press; the in-app inbox stays', async () => {
    stubApi();
    render(<NotificationPreferencesForm />);
    const group = await screen.findByRole('group', { name: 'Browser notifications' });
    expect(within(group).getByText(/This browser cannot show notifications for EVIE\. They stay here in the app\./)).toBeTruthy();
    expect(within(group).queryByRole('button', { name: 'Allow in this browser' })).toBeNull();
    expect(within(group).getByText(/When EVIE is closed, nothing reaches this device: that needs a push service, which is not set up/)).toBeTruthy();
    expect(await screen.findByText(/scheduled source checks need EVIE's server timer, which is off here/)).toBeTruthy();
  });

  it('asks only when the owner presses the button; a denial is explained; the choice is saved with the preferences', async () => {
    const calls = stubApi();
    const fake = fakeNotification('default', 'denied');
    vi.stubGlobal('Notification', fake.N);
    render(<NotificationPreferencesForm />);
    const group = await screen.findByRole('group', { name: 'Browser notifications' });
    expect(fake.N.requestPermission).not.toHaveBeenCalled(); // never on load
    fireEvent.click(within(group).getByRole('button', { name: 'Allow in this browser' }));
    await within(group).findByText(/Blocked for EVIE in this browser\. EVIE cannot ask again/);
    expect(fake.N.requestPermission).toHaveBeenCalledTimes(1);
    expect(within(group).queryByRole('button', { name: 'Allow in this browser' })).toBeNull();
    fireEvent.click(within(group).getByRole('button', { name: 'Show in the browser: off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check connected sources on a schedule: off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true));
    const sent = JSON.parse(String(calls.find((c) => c.init?.method === 'PUT')!.init!.body));
    expect(sent).toMatchObject({ browser: true, proactive: { healthChecks: true } });
  });

  it('granted: says so; a dismissed question changes nothing', async () => {
    stubApi();
    const dismissed = fakeNotification('default', 'default');
    vi.stubGlobal('Notification', dismissed.N);
    render(<NotificationPreferencesForm />);
    const group = await screen.findByRole('group', { name: 'Browser notifications' });
    fireEvent.click(within(group).getByRole('button', { name: 'Allow in this browser' }));
    await within(group).findByText(/You closed the browser's question without choosing\. Nothing changed\./);
  });
});

describe('R6 owner reminders: the Tasks panel', () => {
  const reminder = (extra: Partial<Reminder> = {}): Reminder => ({
    id: 'r1',
    version: 2,
    status: 'scheduled',
    text: 'Synthetic: call the plumber',
    date: '2026-12-20',
    time: '10:00',
    timeZone: 'Europe/London',
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:05:00.000Z',
    delivery: { state: 'waiting', at: null, late: false, notificationId: null },
    history: [
      { version: 1, change: 'created', status: 'scheduled', text: 'Synthetic: call someone', date: '2026-12-20', time: '10:00', timeZone: 'Europe/London', at: '2026-12-10T09:00:00.000Z' },
      { version: 2, change: 'edited', status: 'scheduled', text: 'Synthetic: call the plumber', date: '2026-12-20', time: '10:00', timeZone: 'Europe/London', at: '2026-12-10T09:05:00.000Z' },
    ],
    ...extra,
  });

  it('lists scheduled and finished reminders with their delivery and history; adds, edits, completes and cancels with the version seen', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const finished = reminder({ id: 'r2', status: 'completed', version: 2, text: 'Synthetic: done one', delivery: { state: 'sent', at: '2026-12-11T10:00:00.000Z', late: true, notificationId: 'n' }, history: [] });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init ? { init } : {}) });
      if (!init?.method || init.method === 'GET') return json({ reminders: [reminder(), finished] });
      return json({ reminder: reminder() }, init.method === 'POST' && url.endsWith('/reminders') ? 201 : 200);
    }));
    render(<RemindersPanel />);
    const list = await screen.findByRole('list', { name: 'Scheduled reminders' });
    expect(within(list).getByText('Synthetic: call the plumber')).toBeTruthy();
    expect(within(list).getByText(/2026-12-20 10:00 \(Europe\/London\)\. Will be sent at its time\./)).toBeTruthy();
    expect(within(list).getByText('History (2 versions)')).toBeTruthy();
    expect(within(list).getByText(/"Synthetic: call someone"/)).toBeTruthy(); // the earlier version is kept
    expect(screen.getByText('Done and cancelled (1)')).toBeTruthy();
    expect(screen.getByText(/later than its time \(EVIE was not checking then\)/)).toBeTruthy();

    const form = screen.getByRole('form', { name: 'New reminder' });
    fireEvent.change(within(form).getByLabelText('Remind me to'), { target: { value: 'Synthetic: water the plants' } });
    fireEvent.change(within(form).getByLabelText('Date'), { target: { value: '2026-12-21' } });
    fireEvent.change(within(form).getByLabelText('Time'), { target: { value: '18:30' } });
    fireEvent.change(within(form).getByLabelText('Time zone'), { target: { value: 'Asia/Kolkata' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add reminder' }));
    await screen.findByText('Reminder added.');
    const posted = calls.find((c) => c.init?.method === 'POST' && c.url.endsWith('/reminders'))!;
    expect(JSON.parse(String(posted.init!.body))).toEqual({ text: 'Synthetic: water the plants', date: '2026-12-21', time: '18:30', timeZone: 'Asia/Kolkata' });

    fireEvent.click(await within(await screen.findByRole('list', { name: 'Scheduled reminders' })).findByRole('button', { name: 'Edit' }));
    const edit = screen.getByRole('form', { name: 'Edit reminder' });
    fireEvent.change(within(edit).getByLabelText('Time'), { target: { value: '11:00' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Reminder changed. The earlier version is kept.');
    const patched = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patched.url).toMatch(/\/reminders\/r1$/);
    expect(JSON.parse(String(patched.init!.body))).toMatchObject({ expectedVersion: 2, time: '11:00', text: 'Synthetic: call the plumber' });

    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await screen.findByText('Marked done.');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel reminder' }));
    await screen.findByText('Cancelled. It stays in the history.');
    expect(calls.filter((c) => c.init?.method === 'POST').map((c) => [c.url.replace(/^.*\/reminders/, ''), JSON.parse(String(c.init!.body))])).toEqual([
      ['', { text: 'Synthetic: water the plants', date: '2026-12-21', time: '18:30', timeZone: 'Asia/Kolkata' }],
      ['/r1/complete', { expectedVersion: 2 }],
      ['/r1/cancel', { expectedVersion: 2 }],
    ]);
  });

  it('a refused change (another device changed it) is shown, not hidden', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') return json({ reminders: [reminder()] });
      return json({ error: { code: 'reminder_changed', message: 'This reminder was changed elsewhere. Reload it and try again.' } }, 409);
    }));
    render(<RemindersPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await screen.findByText('This reminder was changed elsewhere. Reload it and try again.');
  });

  it('"Erase for good" asks for the password when the server wants a recent one, then erases', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let erased = false;
    let fresh = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init ? { init } : {}) });
      if (url.endsWith('/auth/reauth')) {
        fresh = true;
        return new Response(null, { status: 204 });
      }
      if (init?.method === 'DELETE') {
        if (!fresh) return json({ error: { code: 'reauth_required', message: 'Enter your password again.' } }, 403);
        erased = true;
        return new Response(null, { status: 204 });
      }
      return json({ reminders: erased ? [] : [reminder()] });
    }));
    render(<RemindersPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Erase for good' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    expect(within(form).getByText(/To erase this reminder and its history for good, enter your password again\./)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'synthetic password' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    await screen.findByText('Erased for good: its text and history are gone.');
    expect(calls.filter((c) => c.init?.method === 'DELETE').map((c) => c.url.replace(/^.*\/reminders/, ''))).toEqual(['/r1', '/r1']);
    await screen.findByText('No scheduled reminders.');
  });
});

describe('R6 browser notifications and the session', () => {
  it('the notifier stops for good after a failure it is told to stop on (the session ended)', async () => {
    const fetchInbox = vi.fn(async () => {
      throw Object.assign(new Error('session ended'), { status: 401 });
    });
    const notifier = createBrowserNotifier({ fetchInbox, show: async () => true, stopOn: (e) => (e as { status?: number }).status === 401 });
    expect(await notifier.check()).toBe(0);
    expect(notifier.stopped).toBe(true);
    expect(await notifier.check()).toBe(0);
    notifier.start();
    expect(fetchInbox).toHaveBeenCalledTimes(1);
  });

  it('its checks are marked as background (they never extend the session); after a 401 they stop and sign-in is asked for', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.stubGlobal('Notification', fakeNotification('granted').N);
    const inbox: RequestInit[] = [];
    let ended = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/notifications/preferences')) return json({ preferences: { quietHours: null, browser: true, categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, { enabled: true, minimumPriority: 'low' }])) }, version: 1 });
      if (url.includes('/notifications?view=inbox')) {
        inbox.push(init ?? {});
        return ended ? json({ error: { code: 'invalid_session', message: 'Your session is invalid or has expired.' } }, 401) : json({ notifications: [], unread: 0 });
      }
      if (url.endsWith('/auth/me')) return json({ error: { code: 'invalid_session', message: 'Your session is invalid or has expired.' } }, 401);
      return json({});
    }));
    // (waitFor polls with setInterval, which is faked here: wait on real timeouts instead.)
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
      expect(cond()).toBe(true);
    };
    const { unmount } = render(
      <MemoryRouter>
        <BrowserNotifier />
      </MemoryRouter>,
    );
    await until(() => inbox.length === 1);
    expect((inbox[0]!.headers as Record<string, string>)[BACKGROUND_HEADER]).toBe('1');
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => inbox.length === 2);
    ended = true; // the session's idle limit passed (background checks never extended it)
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => inbox.length === 3);
    await new Promise((r) => setTimeout(r, 50)); // the 401 is handled (the session re-check, then the stop)
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(inbox.length).toBe(3); // stopped: no more authenticated checks
    unmount();
  });
});
