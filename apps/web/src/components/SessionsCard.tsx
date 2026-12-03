import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { SessionInfo } from '@assistant/shared';
import { useAuth } from '../hooks/useAuth';
import { ApiError, fetchSessions, reauthenticate, revokeAllSessions, revokeSession } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

type Action = { kind: 'one'; session: SessionInfo } | { kind: 'others' } | { kind: 'all' };

const describe = (action: Action) =>
  action.kind === 'one'
    ? `sign out ${action.session.current ? 'this device' : action.session.deviceLabel}`
    : action.kind === 'others'
      ? 'sign out every other device'
      : 'sign out everywhere, including this device';

const when = (iso: string) => new Date(iso).toLocaleString();

/**
 * Device and session visibility (F2.2). Signing out ANOTHER device (one, all others, or everywhere) is sensitive: when
 * the server answers reauth_required (no password proof in the last 10 minutes), the owner is asked for the password,
 * then the action is retried once. Signing out THIS device is an ordinary sign-out and never asks for the password.
 * "Sign out everywhere" ends this device too, so it is confirmed before anything is sent.
 * Labels are self-reported by each browser and are for recognition only.
 */
export function SessionsCard() {
  const { recheck } = useAuth();
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<Action | null>(null);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** "Sign out everywhere" also ends THIS device, so it is confirmed first (F2.2 review R5). */
  const [confirmingAll, setConfirmingAll] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchSessions(controller.signal)
      .then((list) => !controller.signal.aborted && setSessions(list))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const perform = useCallback(
    async (action: Action) => {
      if (action.kind === 'one') await revokeSession(action.session.id);
      else await revokeAllSessions(action.kind === 'all');
      const endedThisDevice = action.kind === 'all' || (action.kind === 'one' && action.session.current);
      setPending(null);
      setNeedsPassword(false);
      setPassword('');
      if (endedThisDevice) recheck(); // the server cleared the cookie; /auth/me now returns 401 and shows sign-in
      else {
        setMessage(action.kind === 'others' ? 'Every other device was signed out.' : `${action.session.deviceLabel} was signed out.`);
        reload();
      }
    },
    [recheck, reload],
  );

  const start = useCallback(
    async (action: Action) => {
      setMessage(null);
      setPending(action);
      setBusy(true);
      try {
        await perform(action);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'reauth_required') setNeedsPassword(true);
        else {
          setPending(null);
          setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
        }
      } finally {
        setBusy(false);
      }
    },
    [perform],
  );

  const confirm = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!pending) return;
      setBusy(true);
      setMessage(null);
      try {
        await reauthenticate(password);
        await perform(pending);
      } catch (error) {
        setPassword('');
        setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
      } finally {
        setBusy(false);
      }
    },
    [password, pending, perform],
  );

  const cancel = () => {
    setPending(null);
    setNeedsPassword(false);
    setPassword('');
    setMessage(null);
    setConfirmingAll(false);
  };

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load your devices" description={loadError} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} />
      </div>
    );
  }
  if (!sessions) return <LoadingPanel label="Loading your devices" />;

  return (
    <div className="panel">
      <p className="hint">Devices signed in to PAPPU. Names are reported by each browser. Signing a device out takes effect immediately.</p>
      <ul className="session-list">
        {sessions.map((session) => (
          <li key={session.id} className="session-item">
            <div>
              <strong>{session.deviceLabel}</strong>
              {session.current ? <span className="session-tag">This device</span> : null}
              <p className="session-meta">Last active {when(session.lastSeenAt)}. Signed in {when(session.createdAt)}.</p>
            </div>
            <button type="button" className="btn" disabled={busy} aria-label={`Sign out ${session.current ? 'this device' : session.deviceLabel}`} onClick={() => void start({ kind: 'one', session })}>
              Sign out
            </button>
          </li>
        ))}
      </ul>

      {needsPassword && pending ? (
        <form className="reauth" onSubmit={(event) => void confirm(event)} aria-label="Confirm with your password">
          <p className="hint">To {describe(pending)}, enter your password again.</p>
          <div className="field">
            <label htmlFor="reauth-password">Password</label>
            <input id="reauth-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <div className="msg-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || password.length === 0} data-busy={busy ? '' : undefined}>Confirm</button>
            <button type="button" className="btn" onClick={cancel} disabled={busy}>Cancel</button>
          </div>
        </form>
      ) : null}

      {message ? <p className="notice" role="status">{message}</p> : null}

      {confirmingAll ? (
        <div className="reauth" role="alertdialog" aria-labelledby="confirm-all-title" aria-describedby="confirm-all-text">
          <strong id="confirm-all-title">Sign out everywhere?</strong>
          <p className="hint" id="confirm-all-text">
            Every device will be signed out, <strong>including this one</strong>. You will need to sign in again here too.
          </p>
          <div className="msg-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                setConfirmingAll(false);
                void start({ kind: 'all' });
              }}
            >
              Sign out everywhere, including this device
            </button>
            <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
          </div>
        </div>
      ) : null}

      <div className="msg-actions">
        <button type="button" className="btn" disabled={busy || sessions.length < 2} onClick={() => void start({ kind: 'others' })}>Sign out all other devices</button>
        <button type="button" className="btn" disabled={busy || confirmingAll} onClick={() => { setMessage(null); setConfirmingAll(true); }}>Sign out everywhere</button>
      </div>
    </div>
  );
}
