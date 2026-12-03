import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthProvider, useAuth } from '../hooks/useAuth';
import { AuthGate } from './AuthGate';
import { apiError, json, mockFetch } from '../test/helpers';

const user = { id: 'u1', email: 'owner@example.test', displayName: 'Owner', createdAt: '2026-11-15T00:00:00.000Z' };
// F2.2: the server's session response carries no token; the session is the HttpOnly cookie the browser keeps.
const session = { expiresAt: '2026-12-15T00:00:00.000Z', user };
const noSession = () => apiError(401, 'unauthorized', 'Authentication is required.');

function SignOutButton() {
  const { signOut } = useAuth();
  return <button onClick={() => void signOut()}>leave</button>;
}
const renderGate = () => render(<AuthProvider><AuthGate><p>Private app</p><SignOutButton /></AuthGate></AuthProvider>);
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** Nothing about the session may ever reach script-readable storage. */
function expectNoClientSideCredential() {
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(document.cookie).toBe('');
}
afterEach(expectNoClientSideCredential);

describe('AuthGate', () => {
  it('asks the server whether a session exists, and shows sign-in when it does not', async () => {
    const { count } = mockFetch({ 'GET /auth/me': noSession });
    renderGate();
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText('Private app')).toBeNull();
    expect(count('GET /auth/me')).toBe(1);
  });

  it('signs in with the auth API; the browser keeps the cookie, the app stores nothing', async () => {
    const { calls } = mockFetch({ 'GET /auth/me': noSession, 'POST /auth/login': () => json(session) });
    renderGate();
    await screen.findByRole('heading', { name: 'Sign in' });
    fill('Email', 'owner@example.test');
    fill('Password', 'correct horse battery staple');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Private app')).toBeTruthy();
    const loginCall = calls.find((c) => c.key === 'POST /auth/login')!;
    expect(loginCall.body).toEqual({ email: 'owner@example.test', password: 'correct horse battery staple' });
    expect(loginCall.headers.get('x-pappu-request')).toBe('1');
    expect(loginCall.headers.get('authorization')).toBeNull();
    expect(loginCall.credentials).toBe('same-origin');
  });

  it('shows the server message for wrong credentials and stays signed out', async () => {
    mockFetch({ 'GET /auth/me': noSession, 'POST /auth/login': () => apiError(401, 'invalid_credentials', 'Email or password is incorrect.') });
    renderGate();
    await screen.findByRole('heading', { name: 'Sign in' });
    fill('Email', 'owner@example.test');
    fill('Password', 'wrong');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Email or password is incorrect.');
    expect(screen.queryByText('Private app')).toBeNull();
  });

  it('creates the owner account, and reports when registration is closed', async () => {
    mockFetch({ 'GET /auth/me': noSession, 'POST /auth/register': () => apiError(403, 'registration_closed', 'Registration is closed: this assistant already has an owner.') });
    renderGate();
    await screen.findByRole('heading', { name: 'Sign in' });
    fireEvent.click(screen.getByRole('button', { name: /Create the owner account/ }));
    expect(screen.getByLabelText('Name')).toBeTruthy();
    fill('Email', 'new@example.test');
    fill('Name', 'New');
    fill('Password', 'a long enough passphrase');
    fill('Setup token', 'synthetic-setup-token');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Registration is closed');
  });

  it('restores a valid session (the browser sent the cookie) without asking again', async () => {
    mockFetch({ 'GET /auth/me': () => json({ user }) });
    renderGate();
    expect(await screen.findByText('Private app')).toBeTruthy();
  });

  it('returns to sign-in when the server says the session has expired', async () => {
    mockFetch({ 'GET /auth/me': () => apiError(401, 'invalid_session', 'Your session is invalid or has expired.') });
    renderGate();
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  it('does not sign the user out just because the server is unreachable', async () => {
    let attempts = 0;
    mockFetch({ 'GET /auth/me': () => { if (++attempts === 1) throw new TypeError('Failed to fetch'); return json({ user }); } });
    renderGate();
    expect((await screen.findByRole('alert')).textContent).toContain("Can't reach the server");
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Private app')).toBeTruthy();
  });

  it('signs out: the server revokes the session and clears the cookie; the app shows sign-in', async () => {
    const { count, calls } = mockFetch({ 'GET /auth/me': () => json({ user }), 'POST /auth/logout': () => new Response(null, { status: 204 }) });
    renderGate();
    fireEvent.click(await screen.findByText('leave'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy());
    expect(count('POST /auth/logout')).toBe(1);
    expect(calls.find((c) => c.key === 'POST /auth/logout')!.headers.get('x-pappu-request')).toBe('1');
  });
});
