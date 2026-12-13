import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { DEFAULT_PROACTIVE, NOTIFICATION_CATEGORIES, NOTIFICATION_PRIORITIES, type NotificationInfo, type NotificationPreferences, type ProactivePreferences, type ProactiveStatus } from '@assistant/shared';
import {
  ApiError,
  dismissNotification,
  fetchNotificationPreferences,
  fetchNotifications,
  markNotification,
  saveNotificationPreferences,
  snoozeNotification,
  fetchProactiveStatus,
} from '../lib/api';
import { PREFERENCES_CHANGED_EVENT, browserNotificationState, requestBrowserPermission, type BrowserNotificationState } from '../lib/browser-notifications';
import { LoadingPanel, StatePanel } from './StatePanel';

const PRIORITY_LABEL: Record<NotificationInfo['priority'], string> = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
const CATEGORY_LABEL: Record<(typeof NOTIFICATION_CATEGORIES)[number], string> = { security: 'Security', integration: 'Connections', memory: 'Memory', life: 'Life', system: 'System' };

/**
 * F8 notifications in the app (R6: also shown by the browser while EVIE is open, when allowed; nothing is pushed to a
 * closed browser or a phone). The inbox shows what needs attention, most important first, each with the reason for its
 * priority. History keeps everything, including notifications held for quiet hours or hidden by a preference. No
 * counters or streaks: notifications exist only for things worth knowing, and reminders only when you set them.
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
              {n.about ? (
                <p className="session-meta">
                  About {n.about.kind === 'action' ? 'an action in Tasks' : `the ${n.about.kind} `}
                  {n.about.kind === 'action' ? '' : n.about.title !== null ? `"${n.about.title}"` : '(deleted since)'}
                </p>
              ) : null}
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
      window.dispatchEvent(new Event(PREFERENCES_CHANGED_EVENT));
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
      <BrowserFields prefs={prefs} setPrefs={setPrefs} />
      <ProactiveFields prefs={prefs} setPrefs={setPrefs} />
      <button type="submit" className="btn btn-primary" disabled={busy} data-busy={busy ? '' : undefined}>Save preferences</button>
      {message ? <p className="notice" role="status">{message}</p> : null}
    </form>
  );
}

/**
 * R6: reminders and alerts. Built only from what you recorded (goal dates, task dates, reviews, approvals, source
 * availability). Reminders start off; nothing here is created unless you turn it on.
 */
function ProactiveFields({ prefs, setPrefs }: { prefs: NotificationPreferences; setPrefs: (p: NotificationPreferences) => void }) {
  const p = prefs.proactive ?? DEFAULT_PROACTIVE;
  const set = (next: Partial<ProactivePreferences>) => setPrefs({ ...prefs, proactive: { ...p, ...next } });
  const toggle = (label: string, on: boolean, flip: () => void) => (
    <button type="button" className={on ? 'btn btn-primary' : 'btn'} aria-pressed={on} aria-label={`${label}: ${on ? 'on' : 'off'}`} onClick={flip}>
      {label}: {on ? 'on' : 'off'}
    </button>
  );
  return (
    <div className="prefs" role="group" aria-label="Reminders and alerts">
      <h3 className="life-subtitle">Reminders and alerts</h3>
      <p className="hint">Built only from what you recorded. EVIE never invents dates or progress, and acts on nothing by itself.</p>
      <ul className="session-list">
        <li className="session-item prefs-row">
          {toggle('Goal target dates', p.goalDeadlines.enabled, () => set({ goalDeadlines: { ...p.goalDeadlines, enabled: !p.goalDeadlines.enabled } }))}
          <label>
            Days before <input type="number" min={0} max={30} value={p.goalDeadlines.leadDays} disabled={!p.goalDeadlines.enabled} onChange={(e) => set({ goalDeadlines: { ...p.goalDeadlines, leadDays: Math.max(0, Math.min(30, Number(e.target.value) || 0)) } })} />
          </label>
        </li>
        <li className="session-item prefs-row">{toggle('Goals past their target date', p.overdueGoals, () => set({ overdueGoals: !p.overdueGoals }))}</li>
        <li className="session-item prefs-row">{toggle('Dated tasks and events on their day', p.taskReminders, () => set({ taskReminders: !p.taskReminders }))}</li>
        <li className="session-item prefs-row">
          {toggle('Daily review reminder', p.dailyReview !== null, () => set({ dailyReview: p.dailyReview === null ? '20:00' : null }))}
          {p.dailyReview !== null ? (
            <label>
              At <input type="time" value={p.dailyReview} required onChange={(e) => set({ dailyReview: e.target.value })} />
            </label>
          ) : null}
        </li>
        <li className="session-item prefs-row">
          {toggle('Monthly review reminder (on the 1st)', p.monthlyReview !== null, () => set({ monthlyReview: p.monthlyReview === null ? '09:00' : null }))}
          {p.monthlyReview !== null ? (
            <label>
              At <input type="time" value={p.monthlyReview} required onChange={(e) => set({ monthlyReview: e.target.value })} />
            </label>
          ) : null}
        </li>
        <li className="session-item prefs-row">{toggle('Actions waiting for approval', p.approvals, () => set({ approvals: !p.approvals }))}</li>
        <li className="session-item prefs-row">{toggle('Connected source unreachable or back', p.sourceAvailability, () => set({ sourceAvailability: !p.sourceAvailability }))}</li>
        <li className="session-item prefs-row">
          {toggle('Check connected sources on a schedule', p.healthChecks === true, () => set({ healthChecks: !(p.healthChecks === true) }))}
          <span className="hint">At most hourly per source, less often while one keeps failing. It only asks whether access still works; it reads nothing.</span>
        </li>
        <li className="session-item prefs-row">
          <label>
            Time zone for dates and reminders{' '}
            <input type="text" maxLength={64} placeholder={prefs.quietHours?.timeZone ?? 'UTC'} value={p.timeZone ?? ''} onChange={(e) => set({ timeZone: e.target.value.trim() ? e.target.value : null })} />
          </label>
        </li>
      </ul>
      <ProactiveStatusLine />
    </div>
  );
}

/** Which delivery channels exist here, and when checks last ran. Only in-app delivery is built and tested. */
function ProactiveStatusLine() {
  const [status, setStatus] = useState<ProactiveStatus | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchProactiveStatus(controller.signal).then((s) => !controller.signal.aborted && setStatus(s), () => undefined);
    return () => controller.abort();
  }, []);
  if (!status) return null;
  return (
    <p className="hint" role="status">
      Delivered in the app, and by the browser while EVIE is open there if you allowed it. Push to a closed browser and Android notifications are blocked (they need a push service or the native app).{' '}
      {status.scheduler.mode === 'in_process' ? `Checked every ${status.scheduler.intervalMinutes} minutes while EVIE's server runs, and whenever you open notifications.` : 'Checked whenever you open notifications; scheduled source checks need EVIE\'s server timer, which is off here.'}{' '}
      Time zone: {status.timeZone}.{status.lastRun ? ` Last check: ${new Date(status.lastRun.at).toLocaleString()}.` : ''}
    </p>
  );
}

const BROWSER_STATE: Record<BrowserNotificationState, string> = {
  unsupported: 'This browser cannot show notifications for EVIE. They stay here in the app.',
  insecure: 'Browser notifications need a secure (https) address. They stay here in the app.',
  default: 'Not allowed in this browser yet. Nothing is asked until you press the button.',
  granted: 'Allowed in this browser.',
  denied: 'Blocked for EVIE in this browser. EVIE cannot ask again: allow notifications for this site in the browser\'s settings if you want them. They stay here in the app.',
};

/**
 * R6: browser notifications. Two separate choices: "Show in the browser" (saved with your preferences, for every
 * browser you use) and this browser's own permission (asked only when you press the button).
 */
function BrowserFields({ prefs, setPrefs }: { prefs: NotificationPreferences; setPrefs: (p: NotificationPreferences) => void }) {
  const [state, setState] = useState<BrowserNotificationState>(() => browserNotificationState());
  const [note, setNote] = useState<string | null>(null);
  const on = prefs.browser === true;
  const allow = async () => {
    const next = await requestBrowserPermission();
    setState(next);
    setNote(next === 'default' ? 'You closed the browser\'s question without choosing. Nothing changed.' : null);
    window.dispatchEvent(new Event(PREFERENCES_CHANGED_EVENT));
  };
  return (
    <div className="prefs" role="group" aria-label="Browser notifications">
      <h3 className="life-subtitle">Browser notifications</h3>
      <button type="button" className={on ? 'btn btn-primary' : 'btn'} aria-pressed={on} aria-label={`Show in the browser: ${on ? 'on' : 'off'}`} onClick={() => setPrefs({ ...prefs, browser: !on })}>
        Show in the browser: {on ? 'on' : 'off'}
      </button>
      <p className="hint" role="status" aria-label="This browser">
        {BROWSER_STATE[state]}
        {state === 'granted' && !on ? ' Turn "Show in the browser" on and save to use it.' : ''}
        {note ? ` ${note}` : ''}
      </p>
      {state === 'default' ? (
        <button type="button" className="btn" onClick={() => void allow()}>
          Allow in this browser
        </button>
      ) : null}
      <p className="hint">
        Only while EVIE is open in the browser (a tab or the installed app); EVIE looks for new notifications once a minute, and a browser may look less often
        while EVIE&apos;s tab is in the background. When EVIE is closed, nothing reaches this device: that needs a push service, which is not set up. The browser shows the title and a short line only, never a
        reminder&apos;s text or a record&apos;s name. Everything stays here in the inbox.
      </p>
    </div>
  );
}
