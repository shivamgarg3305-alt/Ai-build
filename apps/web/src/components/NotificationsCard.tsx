import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { NOTIFICATION_CATEGORIES, NOTIFICATION_PRIORITIES, type NotificationInfo, type NotificationPreferences } from '@assistant/shared';
import {
  ApiError,
  dismissNotification,
  fetchNotificationPreferences,
  fetchNotifications,
  markNotification,
  saveNotificationPreferences,
  snoozeNotification,
} from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const PRIORITY_LABEL: Record<NotificationInfo['priority'], string> = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
const CATEGORY_LABEL: Record<(typeof NOTIFICATION_CATEGORIES)[number], string> = { security: 'Security', integration: 'Connections', memory: 'Memory', life: 'Life', system: 'System' };

/**
 * F8 notifications, in the app only (nothing is pushed to the device). The inbox shows what needs attention, most
 * important first, each with the reason for its priority. History keeps everything, including notifications held for
 * quiet hours or hidden by a preference. No counters, streaks or reminders: notifications exist only for things worth
 * knowing.
 */
export function NotificationsCard() {
  const [view, setView] = useState<'inbox' | 'history'>('inbox');
  const [data, setData] = useState<{ notifications: NotificationInfo[]; unread: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchNotifications(view, controller.signal)
      .then((d) => !controller.signal.aborted && setData(d))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [view, attempt]);

  const act = useCallback(async (run: () => Promise<void>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await run();
      setMessage(done);
      setAttempt((n) => n + 1);
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }, []);

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load notifications" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!data) return <LoadingPanel label="Loading notifications" />;

  return (
    <div className="panel">
      <div className="life-views" role="group" aria-label="Notification view">
        <button type="button" className="btn" aria-pressed={view === 'inbox'} onClick={() => setView('inbox')}>Inbox</button>
        <button type="button" className="btn" aria-pressed={view === 'history'} onClick={() => setView('history')}>History</button>
      </div>
      <p className="hint">
        {view === 'inbox'
          ? data.notifications.length === 0 ? 'Nothing needs your attention.' : `${data.unread === 0 ? 'All read.' : `${data.unread} unread.`} Most important first.`
          : 'Everything, newest first, including notifications held for quiet hours or hidden by your preferences.'}
      </p>
      <ul className="session-list" aria-label={view === 'inbox' ? 'Notifications' : 'Notification history'}>
        {data.notifications.map((n) => (
          <li key={n.id} className="session-item memory-item">
            <div>
              <strong>{n.title}</strong>
              <span className="session-tag">{PRIORITY_LABEL[n.priority]}</span>
              {!n.read ? <span className="session-tag">Unread</span> : null}
              <p className="session-meta">{n.body}</p>
              <details className="msg-details">
                <summary>Why this priority?</summary>
                <p>{n.reason}</p>
                <p>{n.deliveryNote}</p>
                <p>
                  Source: {CATEGORY_LABEL[n.category]} ({n.source.signal}). {new Date(n.createdAt).toLocaleString()}.
                  {n.occurrences > 1 ? ` Happened ${n.occurrences} times; repeats were not shown again.` : ''}
                  {n.dismissed ? ' Dismissed.' : ''}
                  {n.snoozedUntil ? ` Snoozed until ${new Date(n.snoozedUntil).toLocaleString()}.` : ''}
                </p>
              </details>
              {view === 'inbox' ? (
                <div className="msg-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => void act(() => markNotification(n.id, !n.read), n.read ? 'Marked unread.' : 'Marked read.')}>
                    {n.read ? 'Mark unread' : 'Mark read'}
                  </button>
                  <button type="button" className="btn" disabled={busy} onClick={() => void act(() => snoozeNotification(n.id, 60), 'Snoozed for an hour.')}>Snooze 1 hour</button>
                  <button type="button" className="btn" disabled={busy} onClick={() => void act(() => dismissNotification(n.id), 'Dismissed. It stays in history.')}>Dismiss</button>
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {message ? <p className="notice" role="status">{message}</p> : null}
      <NotificationPreferencesForm />
    </div>
  );
}

const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/** Quiet hours and per-category preferences. High and urgent security notifications are always shown. */
export function NotificationPreferencesForm() {
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchNotificationPreferences(controller.signal)
      .then((r) => !controller.signal.aborted && setPrefs(r.preferences))
      .catch((error: unknown) => !controller.signal.aborted && setMessage(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, []);

  if (!prefs) return message ? <p className="notice" role="alert">{message}</p> : null;
  const quiet = prefs.quietHours;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await saveNotificationPreferences(prefs);
      setMessage('Preferences saved.');
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="prefs" onSubmit={(e) => void save(e)} aria-label="Notification preferences">
      <h3 className="life-subtitle">Preferences</h3>
      <button
        type="button"
        className={quiet ? 'btn btn-primary' : 'btn'}
        aria-pressed={quiet !== null}
        onClick={() => setPrefs({ ...prefs, quietHours: quiet ? null : { start: '22:00', end: '07:00', timeZone: browserTimeZone() } })}
      >
        Quiet hours: {quiet ? 'on' : 'off'}
      </button>
      {quiet ? (
        <div className="prefs-row">
          <label>
            From <input type="time" value={quiet.start} required onChange={(e) => setPrefs({ ...prefs, quietHours: { ...quiet, start: e.target.value } })} />
          </label>
          <label>
            Until <input type="time" value={quiet.end} required onChange={(e) => setPrefs({ ...prefs, quietHours: { ...quiet, end: e.target.value } })} />
          </label>
          <label>
            Time zone <input type="text" value={quiet.timeZone} required maxLength={64} onChange={(e) => setPrefs({ ...prefs, quietHours: { ...quiet, timeZone: e.target.value } })} />
          </label>
          <p className="hint">During quiet hours only urgent notifications are shown; the rest wait until they end.</p>
        </div>
      ) : null}
      <ul className="session-list">
        {NOTIFICATION_CATEGORIES.map((category) => {
          const pref = prefs.categories[category];
          const set = (next: Partial<typeof pref>) => setPrefs({ ...prefs, categories: { ...prefs.categories, [category]: { ...pref, ...next } } });
          return (
            <li key={category} className="session-item prefs-row">
              <strong>{CATEGORY_LABEL[category]}</strong>
              <button type="button" className={pref.enabled ? 'btn btn-primary' : 'btn'} aria-pressed={pref.enabled} aria-label={`${CATEGORY_LABEL[category]} notifications: ${pref.enabled ? 'on' : 'off'}`} onClick={() => set({ enabled: !pref.enabled })}>
                {pref.enabled ? 'On' : 'Off'}
              </button>
              <label>
                From priority{' '}
                <select value={pref.minimumPriority} disabled={!pref.enabled} onChange={(e) => set({ minimumPriority: e.target.value as typeof pref.minimumPriority })}>
                  {NOTIFICATION_PRIORITIES.map((p) => (
                    <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>
                  ))}
                </select>
              </label>
            </li>
          );
        })}
      </ul>
      <p className="hint">High and urgent security notifications are always shown. Hidden notifications are kept in history.</p>
      <button type="submit" className="btn btn-primary" disabled={busy} data-busy={busy ? '' : undefined}>Save preferences</button>
      {message ? <p className="notice" role="status">{message}</p> : null}
    </form>
  );
}
