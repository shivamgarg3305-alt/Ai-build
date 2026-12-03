import { useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { StatusBanner } from '../components/StatusBanner';
import { useAuth } from '../hooks/useAuth';

type Mode = 'signin' | 'create' | 'recover';

export function SignInPage() {
  const { state, signIn, signUp, recover } = useAuth();
  const ended = state.status === 'signedOut' && state.reason === 'ended';
  const [mode, setMode] = useState<Mode>('signin');
  const creating = mode === 'create';
  const recovering = mode === 'recover';
  const [recoveryCode, setRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) await signUp(email, displayName, password, setupToken);
      else if (recovering) await recover(email, recoveryCode, password);
      else await signIn(email, password);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <div className="signin-stack">
      <StatusBanner />
      {ended && mode === 'signin' ? (
        <p className="notice" role="status">
          <strong>Your session on this device has ended.</strong> It expired, or this device was signed out from another device or with a password reset. Sign in again to continue; your conversations are kept on your server.
        </p>
      ) : null}
      <form className="panel signin-card" onSubmit={submit} aria-labelledby="signin-title">
        <h1 id="signin-title">{creating ? 'Create the owner account' : recovering ? 'Reset your password' : 'Sign in'}</h1>
        <p className="state-text">
          {creating
            ? 'There can be only one owner. Registration closes after this.'
            : recovering
              ? 'Use one of your saved recovery codes. Each code works once. Every device will be signed out.'
              : 'Your assistant is private to you.'}
        </p>

        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" type="email" autoComplete="email" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {creating ? (
          <div className="field">
            <label htmlFor="displayName">Name</label>
            <input id="displayName" type="text" autoComplete="name" required maxLength={80} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </div>
        ) : null}
        {recovering ? (
          <div className="field">
            <label htmlFor="recoveryCode">Recovery code</label>
            <input id="recoveryCode" type="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} required maxLength={64} value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value)} />
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="password">{recovering ? 'New password' : 'Password'}</label>
          <input id="password" type="password" autoComplete={creating || recovering ? 'new-password' : 'current-password'} required minLength={creating || recovering ? 12 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
          {creating || recovering ? <span className="hint">At least 12 characters.</span> : null}
        </div>

        {creating ? (
          <div className="field">
            <label htmlFor="setupToken">Setup token</label>
            <input id="setupToken" type="password" autoComplete="off" spellCheck={false} required maxLength={256} value={setupToken} onChange={(e) => setSetupToken(e.target.value)} />
            <span className="hint">The one-time BOOTSTRAP_TOKEN from the server configuration.</span>
          </div>
        ) : null}

        {error ? <p className="msg-error" role="alert">{error}</p> : null}
        <button type="submit" className="btn btn-primary" disabled={busy} data-busy={busy ? '' : undefined}>
          {busy ? 'Please wait…' : creating ? 'Create account' : recovering ? 'Reset password and sign in' : 'Sign in'}
        </button>
        {mode === 'signin' ? (
          <>
            <button type="button" className="btn-link" onClick={() => { setMode('recover'); setError(null); }}>
              Forgot your password? Use a recovery code
            </button>
            <button type="button" className="btn-link" onClick={() => { setMode('create'); setError(null); }}>
              First time here? Create the owner account
            </button>
          </>
        ) : (
          <button type="button" className="btn-link" onClick={() => { setMode('signin'); setError(null); }}>
            Back to sign in
          </button>
        )}
      </form>
      </div>
    </main>
  );
}
