import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Reminder } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, createReminder, editReminder, eraseReminder, fetchReminders, setReminderState } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
const when = (iso: string) => new Date(iso).toLocaleString();

const DELIVERY: Record<Reminder['delivery']['state'], (r: Reminder) => string> = {
  waiting: () => 'Will be sent at its time.',
  due: () => 'Its time has come: it is sent at EVIE\'s next check.',
  sent: (r) => `Sent ${r.delivery.at ? when(r.delivery.at) : ''}${r.delivery.late ? ', later than its time (EVIE was not checking then)' : ''}.`,
  missed: () => 'Missed: its time passed more than 7 days before EVIE next checked, so it was not sent.',
  not_sent: (r) => `Not sent: it was ${r.status} first.`,
};
const CHANGE: Record<Reminder['history'][number]['change'], string> = { created: 'Created', edited: 'Edited', completed: 'Completed', cancelled: 'Cancelled' };

/**
 * R6 owner reminders: your own words at a date and time you choose. Every change is kept as a version; completed and
 * cancelled reminders stay in the history. EVIE never writes or moves a reminder. "Erase for good" removes the text of
 * every version (password needed; recorded in the deletion journal), leaving no history to view.
 */
export function RemindersPanel() {
  const [reminders, setReminders] = useState<Reminder[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const flow = useSensitiveAction();
  const erase = (r: Reminder) =>
    void flow.start('erase this reminder and its history for good', async () => {
      await eraseReminder(r.id);
      flow.setMessage('Erased for good: its text and history are gone.');
      setAttempt((n) => n + 1);
    });

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchReminders(controller.signal).then(
      (list) => !controller.signal.aborted && setReminders(list),
      (error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'),
    );
    return () => controller.abort();
  }, [attempt]);

  const act = useCallback(async (run: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await run();
      setMessage(done);
      setEditing(null);
      setAttempt((n) => n + 1);
      return true;
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load reminders" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!reminders) return <LoadingPanel label="Loading reminders" />;
  const scheduled = reminders.filter((r) => r.status === 'scheduled');
  const finished = reminders.filter((r) => r.status !== 'scheduled');

  return (
    <div className="panel">
      <p className="hint">
        Your own reminders, in your words, at the date and time you choose. EVIE sends each one once (quiet hours and your notification preferences apply) and never
        writes or moves one. Every change is kept.
      </p>
      <ReminderForm
        label="New reminder"
        submitLabel="Add reminder"
        busy={busy}
        initial={{ text: '', date: '', time: '', timeZone: browserTimeZone() }}
        onSubmit={(v) => act(() => createReminder(v), 'Reminder added.')}
      />
      <ul className="session-list" aria-label="Scheduled reminders">
        {scheduled.length === 0 ? <li className="session-item">No scheduled reminders.</li> : null}
        {scheduled.map((r) => (
          <li key={r.id} className="session-item memory-item">
            <div>
              <strong>{r.text}</strong>
              <p className="session-meta">
                {r.date} {r.time} ({r.timeZone}). {DELIVERY[r.delivery.state](r)}
              </p>
              {editing === r.id ? (
                <ReminderForm
                  label="Edit reminder"
                  submitLabel="Save changes"
                  busy={busy}
                  initial={{ text: r.text, date: r.date, time: r.time, timeZone: r.timeZone }}
                  onSubmit={(v) => act(() => editReminder(r.id, { expectedVersion: r.version, ...v }), 'Reminder changed. The earlier version is kept.')}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <div className="msg-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => setEditing(r.id)}>Edit</button>
                  <button type="button" className="btn" disabled={busy} onClick={() => void act(() => setReminderState(r.id, 'complete', r.version), 'Marked done.')}>Done</button>
                  <button type="button" className="btn" disabled={busy} onClick={() => void act(() => setReminderState(r.id, 'cancel', r.version), 'Cancelled. It stays in the history.')}>Cancel reminder</button>
                  <button type="button" className="btn" disabled={busy || flow.busy} onClick={() => erase(r)}>Erase for good</button>
                </div>
              )}
              <History reminder={r} />
            </div>
          </li>
        ))}
      </ul>
      {finished.length > 0 ? (
        <details className="msg-details">
          <summary>Done and cancelled ({finished.length})</summary>
          <ul className="session-list" aria-label="Done and cancelled reminders">
            {finished.map((r) => (
              <li key={r.id} className="session-item memory-item">
                <div>
                  <strong>{r.text}</strong>
                  <p className="session-meta">
                    {r.status === 'completed' ? 'Done' : 'Cancelled'} {when(r.updatedAt)}. Was set for {r.date} {r.time} ({r.timeZone}). {DELIVERY[r.delivery.state](r)}
                  </p>
                  <History reminder={r} />
                  <div className="msg-actions">
                    <button type="button" className="btn" disabled={busy || flow.busy} onClick={() => erase(r)}>Erase for good</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <ReauthForm flow={flow} id="reminder-reauth-password" />
      {message ? <p className="notice" role="status">{message}</p> : null}
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}

function History({ reminder }: { reminder: Reminder }) {
  if (reminder.history.length < 2) return null;
  return (
    <details className="msg-details">
      <summary>History ({reminder.history.length} versions)</summary>
      <ol className="session-list" aria-label="Reminder history">
        {reminder.history.map((h) => (
          <li key={h.version} className="session-meta">
            {CHANGE[h.change]} {when(h.at)}: "{h.text}", {h.date} {h.time} ({h.timeZone})
          </li>
        ))}
      </ol>
    </details>
  );
}

interface Values {
  text: string;
  date: string;
  time: string;
  timeZone: string;
}

function ReminderForm({ label, submitLabel, busy, initial, onSubmit, onCancel }: { label: string; submitLabel: string; busy: boolean; initial: Values; onSubmit: (v: Values) => Promise<boolean>; onCancel?: () => void }) {
  const [v, setV] = useState(initial);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await onSubmit({ ...v, text: v.text.trim(), timeZone: v.timeZone.trim() })) setV(initial);
  };
  const id = label.toLowerCase().replace(/\s+/g, '-');
  return (
    <form className="field prefs" aria-label={label} onSubmit={(e) => void submit(e)}>
      <label htmlFor={`${id}-text`}>Remind me to</label>
      <input id={`${id}-text`} value={v.text} required maxLength={500} onChange={(e) => setV({ ...v, text: e.target.value })} />
      <div className="prefs-row">
        <label>
          Date <input type="date" value={v.date} required onChange={(e) => setV({ ...v, date: e.target.value })} />
        </label>
        <label>
          Time <input type="time" value={v.time} required onChange={(e) => setV({ ...v, time: e.target.value })} />
        </label>
        <label>
          Time zone <input type="text" value={v.timeZone} required maxLength={64} onChange={(e) => setV({ ...v, timeZone: e.target.value })} />
        </label>
      </div>
      <div className="msg-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || v.text.trim().length === 0}>{submitLabel}</button>
        {onCancel ? <button type="button" className="btn" onClick={onCancel}>Keep as it is</button> : null}
      </div>
    </form>
  );
}
