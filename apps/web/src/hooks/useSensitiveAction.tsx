import { useCallback, useState, type FormEvent } from 'react';
import { ApiError, reauthenticate } from '../lib/api';

interface Pending {
  /** What the owner is confirming, e.g. "stop trusting Firefox on Android". */
  label: string;
  run: () => Promise<void>;
}

/**
 * Runs a sensitive action; when the server answers reauth_required (no password proof in the last 10 minutes), it asks
 * for the password, re-authenticates, then retries the action once (F2.2 boundary). Shared by the F2.3 panels.
 */
export function useSensitiveAction() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const start = useCallback(async (label: string, run: () => Promise<void>) => {
    setMessage(null);
    setBusy(true);
    try {
      await run();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'reauth_required') setPending({ label, run });
      else setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }, []);

  const confirm = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!pending) return;
      setBusy(true);
      setMessage(null);
      try {
        await reauthenticate(password);
        const action = pending;
        setPending(null);
        setPassword('');
        await action.run();
      } catch (error) {
        setPassword('');
        setMessage(error instanceof ApiError ? error.message : 'Something went wrong.');
      } finally {
        setBusy(false);
      }
    },
    [password, pending],
  );

  const cancel = useCallback(() => {
    setPending(null);
    setPassword('');
    setMessage(null);
  }, []);

  return { start, confirm, cancel, pending, password, setPassword, busy, message, setMessage };
}

export function ReauthForm({ flow, id }: { flow: ReturnType<typeof useSensitiveAction>; id: string }) {
  if (!flow.pending) return null;
  return (
    <form className="reauth" onSubmit={(event) => void flow.confirm(event)} aria-label="Confirm with your password">
      <p className="hint">To {flow.pending.label}, enter your password again.</p>
      <div className="field">
        <label htmlFor={id}>Password</label>
        <input id={id} type="password" autoComplete="current-password" required value={flow.password} onChange={(e) => flow.setPassword(e.target.value)} />
      </div>
      <div className="msg-actions">
        <button type="submit" className="btn btn-primary" disabled={flow.busy || flow.password.length === 0} data-busy={flow.busy ? '' : undefined}>Confirm</button>
        <button type="button" className="btn" onClick={flow.cancel} disabled={flow.busy}>Cancel</button>
      </div>
    </form>
  );
}
