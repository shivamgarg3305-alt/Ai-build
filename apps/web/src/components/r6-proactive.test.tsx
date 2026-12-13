// R6 web: reminders start off and are saved as chosen; the channel status is honest about what exists.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROACTIVE, NOTIFICATION_CATEGORIES } from '@assistant/shared';
import { NotificationPreferencesForm } from './NotificationsCard';

afterEach(() => vi.unstubAllGlobals());

describe('R6: reminders and alerts', () => {
  it('shows the defaults, saves a change, and states the channels honestly', async () => {
    const preferences = { quietHours: null, proactive: DEFAULT_PROACTIVE, categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, { enabled: true, minimumPriority: 'low' }])) };
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const body = url.endsWith('/notifications/proactive')
        ? { scheduler: { mode: 'in_process', intervalMinutes: 5 }, lastRun: null, channels: { inApp: 'working', browser: 'while_open', webPush: 'blocked', android: 'blocked' }, healthChecks: { enabled: false, minIntervalMinutes: 60, maxIntervalMinutes: 360 }, timeZone: 'UTC' }
        : { preferences, version: 1 };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    render(<NotificationPreferencesForm />);
    const goals = await screen.findByRole('button', { name: 'Goal target dates: off' });
    expect(screen.getByRole('button', { name: 'Actions waiting for approval: on' })).toBeTruthy();
    expect(await screen.findByText(/Delivered in the app, and by the browser while EVIE is open there if you allowed it\. Push to a closed browser and Android notifications are blocked/)).toBeTruthy();
    fireEvent.click(goals);
    fireEvent.click(screen.getByRole('button', { name: 'Daily review reminder: off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true));
    const sent = JSON.parse(String(calls.find((c) => c.init?.method === 'PUT')!.init!.body));
    expect(sent.proactive).toMatchObject({ goalDeadlines: { enabled: true, leadDays: 1 }, dailyReview: '20:00', overdueGoals: false, approvals: true });
  });
});
