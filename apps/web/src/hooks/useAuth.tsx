import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { PublicUser } from '@assistant/shared';
import { ApiError, acknowledgeRecoveryNotice, fetchMe, login, logout, recoverAccount, register } from '../lib/api';
import { onUnauthorized } from '../lib/session';

export type AuthState =
  | { status: 'checking' }
  /** `ended`: this device WAS signed in and the server ended the session (expired, signed out elsewhere, revoked). */
  | { status: 'signedOut'; reason?: 'ended' }
  | { status: 'error'; message: string }
  | { status: 'signedIn'; user: PublicUser };

interface AuthContextValue {
  state: AuthState;
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, displayName: string, password: string, bootstrapToken: string): Promise<void>;
  signOut(): Promise<void>;
  /** Resets a forgotten password with a recovery code, and signs in (F2.3). */
  recover(email: string, code: string, newPassword: string): Promise<void>;
  /** Hides the "password was reset with a recovery code" notice (F2.3). */
  acknowledgeRecovery(): Promise<void>;
  recheck(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  // F2.2: whether a session exists is known only to the server (the cookie is HttpOnly), so every start asks /auth/me.
  const [state, setState] = useState<AuthState>({ status: 'checking' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'checking' });
    fetchMe()
      .then((user) => !cancelled && setState({ status: 'signedIn', user }))
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) setState({ status: 'signedOut' });
        else setState({ status: 'error', message: error instanceof ApiError ? error.message : 'Something went wrong.' });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  useEffect(() => onUnauthorized(() => setState({ status: 'signedOut', reason: 'ended' })), []);

  const signIn = useCallback(async (email: string, password: string) => {
    const session = await login(email, password); // the server sets the HttpOnly cookie
    setState({ status: 'signedIn', user: session.user });
  }, []);

  const signUp = useCallback(async (email: string, displayName: string, password: string, bootstrapToken: string) => {
    const session = await register(email, displayName, password, bootstrapToken);
    setState({ status: 'signedIn', user: session.user });
  }, []);

  const signOut = useCallback(async () => {
    try {
      await logout();
    } catch {
      /* the server clears the cookie; if it could not be reached, the next request finds no valid session */
    }
    setState({ status: 'signedOut' });
  }, []);

  const recover = useCallback(async (email: string, code: string, newPassword: string) => {
    const session = await recoverAccount(email, code, newPassword);
    setState({ status: 'signedIn', user: session.user });
  }, []);

  const acknowledgeRecovery = useCallback(async () => {
    await acknowledgeRecoveryNotice();
    setState((current) => (current.status === 'signedIn' ? { status: 'signedIn', user: { ...current.user, recoveryNoticeAt: null } } : current));
  }, []);

  const recheck = useCallback(() => setAttempt((n) => n + 1), []);
  const value = useMemo(
    () => ({ state, signIn, signUp, signOut, recover, acknowledgeRecovery, recheck }),
    [state, signIn, signUp, signOut, recover, acknowledgeRecovery, recheck],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
