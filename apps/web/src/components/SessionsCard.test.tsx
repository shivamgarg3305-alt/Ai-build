import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AuthProvider } from '../hooks/useAuth';
import { SessionsCard } from './SessionsCard';
import { apiError, json, mockFetch } from '../test/helpers';

const user = { id: 'u1', email: 'owner@example.test', displayName: 'Owner', createdAt: '2026-11-15T00:00:00.000Z' };
const sessions = [
  { id: 's-this', deviceLabel: 'Chrome on Linux', createdAt: '2026-11-20T10:00:00.000Z', lastSeenAt: '2026-11-28T10:00:00.000Z', expiresAt: '2026-12-20T10:00:00.000Z', current: true },
  { id: 's-phone', deviceLabel: 'Firefox on Android', createdAt: '2026-11-21T10:00:00.000Z', lastSeenAt: '2026-11-27T10:00:00.000Z', expiresAt: '2026-12-21T10:00:00.000Z', current: false },
];
const reauthRequired = () => apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 });
const renderCard = () => render(<AuthProvider><SessionsCard /></AuthProvider>);

describe('SessionsCard (device and session visibility)', () => {
  it('lists each signed-in device with its label and marks this one', async () => {
    mockFetch({ 'GET /auth/me': () => json({ user }), 'GET /auth/sessions': () => json({ sessions }) });
    renderCard();
    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('Chrome on Linux')).toBeTruthy();
    expect(within(items[0]!).getByText('This device')).toBeTruthy();
    expect(within(items[1]!).getByText('Firefox on Android')).toBeTruthy();
    expect(within(items[1]!).queryByText('This device')).toBeNull();
    expect(within(items[0]!).getByRole('button', { name: 'Sign out this device' })).toBeTruthy();
    expect(within(items[1]!).getByRole('button', { name: 'Sign out Firefox on Android' })).toBeTruthy();
  });

  it('signs another device out directly while the re-authentication window is open', async () => {
    let list = sessions;
    const { count } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/sessions': () => json({ sessions: list }),
      'DELETE /auth/sessions/s-phone': () => { list = [sessions[0]!]; return new Response(null, { status: 204 }); },
    });
    renderCard();
    const phone = (await screen.findAllByRole('listitem'))[1]!;
    fireEvent.click(within(phone).getByRole('button', { name: 'Sign out Firefox on Android' }));
    expect((await screen.findByRole('status')).textContent).toBe('Firefox on Android was signed out.');
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    expect(count('DELETE /auth/sessions/s-phone')).toBe(1);
    expect(count('POST /auth/reauth')).toBe(0);
  });

  it('asks for the password when the server requires re-authentication, then retries the action once', async () => {
    let fresh = false;
    const { calls, count } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/sessions': () => json({ sessions }),
      'POST /auth/sessions/revoke-all': () => (fresh ? json({ revoked: 1 }) : reauthRequired()),
      'POST /auth/reauth': () => { fresh = true; return new Response(null, { status: 204 }); },
    });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out all other devices' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    expect(within(form).getByText('To sign out every other device, enter your password again.')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect((await screen.findByRole('status')).textContent).toBe('Every other device was signed out.');
    expect(count('POST /auth/sessions/revoke-all')).toBe(2);
    expect(calls.find((c) => c.key === 'POST /auth/reauth')!.body).toEqual({ password: 'correct horse battery staple' });
    expect(calls.find((c) => c.key === 'POST /auth/sessions/revoke-all')!.body).toEqual({ includeCurrent: false });
    expect(screen.queryByRole('form', { name: 'Confirm with your password' })).toBeNull();
  });

  it('keeps the owner signed in and shows the error when the re-authentication password is wrong', async () => {
    const { count } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/sessions': () => json({ sessions }),
      'DELETE /auth/sessions/s-phone': reauthRequired,
      'POST /auth/reauth': () => apiError(401, 'invalid_credentials', 'The password is incorrect.'),
    });
    renderCard();
    fireEvent.click(within((await screen.findAllByRole('listitem'))[1]!).getByRole('button', { name: 'Sign out Firefox on Android' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'wrong one' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect((await screen.findByRole('status')).textContent).toBe('The password is incorrect.');
    expect((within(form).getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect(count('DELETE /auth/sessions/s-phone')).toBe(1); // not retried without a successful re-authentication
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('"Sign out everywhere" asks for confirmation first, saying this device is included; Cancel sends nothing', async () => {
    const { count } = mockFetch({ 'GET /auth/me': () => json({ user }), 'GET /auth/sessions': () => json({ sessions }) });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out everywhere?' });
    expect(dialog.textContent).toContain('including this one');
    expect(within(dialog).getByRole('button', { name: 'Sign out everywhere, including this device' })).toBeTruthy();
    expect(count('POST /auth/sessions/revoke-all')).toBe(0); // nothing sent before confirming
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(count('POST /auth/sessions/revoke-all')).toBe(0);
  });

  it('confirming "everywhere" sends includeCurrent: true, ends this session, and re-checks it with the server', async () => {
    let signedIn = true;
    const { count, calls } = mockFetch({
      'GET /auth/me': () => (signedIn ? json({ user }) : apiError(401, 'unauthorized', 'Authentication is required.')),
      'GET /auth/sessions': () => json({ sessions }),
      'POST /auth/sessions/revoke-all': () => { signedIn = false; return json({ revoked: 2 }); },
    });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere, including this device' }));
    await waitFor(() => expect(count('GET /auth/me')).toBe(2));
    expect(calls.filter((c) => c.key === 'POST /auth/sessions/revoke-all').map((c) => c.body)).toEqual([{ includeCurrent: true }]);
  });

  it('"Sign out all other devices" stays a separate one-step action with includeCurrent: false', async () => {
    const { calls } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/sessions': () => json({ sessions }),
      'POST /auth/sessions/revoke-all': () => json({ revoked: 1 }),
    });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out all other devices' }));
    expect((await screen.findByRole('status')).textContent).toBe('Every other device was signed out.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.filter((c) => c.key === 'POST /auth/sessions/revoke-all').map((c) => c.body)).toEqual([{ includeCurrent: false }]);
  });

  it('signing out THIS device never asks for the password', async () => {
    let signedIn = true;
    const { count } = mockFetch({
      'GET /auth/me': () => (signedIn ? json({ user }) : apiError(401, 'unauthorized', 'Authentication is required.')),
      'GET /auth/sessions': () => json({ sessions }),
      'DELETE /auth/sessions/s-this': () => { signedIn = false; return new Response(null, { status: 204 }); },
    });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out this device' }));
    await waitFor(() => expect(count('GET /auth/me')).toBe(2));
    expect(screen.queryByRole('form', { name: 'Confirm with your password' })).toBeNull();
    expect(count('POST /auth/reauth')).toBe(0);
  });
});
