import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AuthProvider } from '../hooks/useAuth';
import { SignInPage } from '../pages/SignInPage';
import { apiError, json, mockFetch } from '../test/helpers';
import { RecoveryCodesCard } from './RecoveryCodesCard';
import { RecoveryNotice } from './RecoveryNotice';
import { TrustedDevicesCard } from './TrustedDevicesCard';

const user = { id: 'u1', email: 'owner@example.test', displayName: 'Owner', createdAt: '2026-11-15T00:00:00.000Z', recoveryNoticeAt: null };
const devices = [
  { id: 'd-this', label: 'Chrome on Linux', createdAt: '2026-11-20T10:00:00.000Z', lastUsedAt: '2026-11-28T10:00:00.000Z', expiresAt: '2027-05-20T10:00:00.000Z', current: true },
  { id: 'd-phone', label: 'Firefox on Android', createdAt: '2026-11-21T10:00:00.000Z', lastUsedAt: '2026-11-27T10:00:00.000Z', expiresAt: '2027-05-21T10:00:00.000Z', current: false },
];
const CODES = ['ABCDE-FGHJK-MNPQR-STVWX', '01234-56789-ABCDE-FGHJK'];
const reauthRequired = () => apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 });
const inAuth = (node: JSX.Element) => render(<AuthProvider><MemoryRouter>{node}</MemoryRouter></AuthProvider>);

/** Nothing about codes or devices may reach script-readable storage. */
const expectNoClientStorage = () => {
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(document.cookie).toBe('');
};

describe('RecoveryCodesCard', () => {
  it('shows new codes once, keeps them only on screen, and hides them for good when confirmed', async () => {
    let generated = false;
    mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/recovery-codes': () => json(generated ? { generatedAt: '2026-12-01T00:00:00.000Z', total: 10, remaining: 10 } : { generatedAt: null, total: 0, remaining: 0 }),
      'POST /auth/recovery-codes': () => ((generated = true), json({ codes: CODES, generatedAt: '2026-12-01T00:00:00.000Z' }, 201)),
    });
    inAuth(<RecoveryCodesCard />);
    expect(await screen.findByText(/No recovery codes yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Generate recovery codes' }));
    const region = await screen.findByRole('region', { name: 'Your new recovery codes' });
    for (const code of CODES) expect(within(region).getByText(code)).toBeTruthy();
    expectNoClientStorage();
    fireEvent.click(within(region).getByRole('button', { name: 'I have saved these codes' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Your new recovery codes' })).toBeNull());
    for (const code of CODES) expect(screen.queryByText(code)).toBeNull();
    expect(await screen.findByText(/10 of 10 codes unused/)).toBeTruthy();
  });

  it('asks before replacing existing codes, and asks for the password when the server requires it', async () => {
    let fresh = false;
    const { count, calls } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/recovery-codes': () => json({ generatedAt: '2026-11-01T00:00:00.000Z', total: 10, remaining: 2 }),
      'POST /auth/recovery-codes': () => (fresh ? json({ codes: CODES, generatedAt: '2026-12-01T00:00:00.000Z' }, 201) : reauthRequired()),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    inAuth(<RecoveryCodesCard />);
    expect(await screen.findByText('Few codes left. Generate a new set.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Generate new codes' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Replace your recovery codes?' });
    expect(dialog.textContent).toContain('Every code you saved before will stop working');
    expect(count('POST /auth/recovery-codes')).toBe(0); // nothing sent before confirming
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate new codes' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('region', { name: 'Your new recovery codes' })).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /auth/reauth')!.body).toEqual({ password: 'correct horse battery staple' });
    expect(count('POST /auth/recovery-codes')).toBe(2);
  });
});

describe('TrustedDevicesCard', () => {
  it('lists trusted browsers; removing another one asks for the password, then removes it', async () => {
    let list = devices;
    let fresh = false;
    const { count } = mockFetch({
      'GET /auth/me': () => json({ user }),
      'GET /auth/devices': () => json({ devices: list }),
      'DELETE /auth/devices/d-phone': () => (fresh ? ((list = [devices[0]!]), new Response(null, { status: 204 })) : reauthRequired()),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    inAuth(<TrustedDevicesCard />);
    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('This browser')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop trusting Firefox on Android' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    expect(form.textContent).toContain('To stop trusting Firefox on Android');
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect((await screen.findByRole('status')).textContent).toBe('Firefox on Android is no longer trusted and was signed out.');
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    expect(count('DELETE /auth/devices/d-phone')).toBe(2);
  });

  it('removing THIS browser never asks for the password and re-checks the session', async () => {
    let signedIn = true;
    const { count } = mockFetch({
      'GET /auth/me': () => (signedIn ? json({ user }) : apiError(401, 'unauthorized', 'Authentication is required.')),
      'GET /auth/devices': () => json({ devices }),
      'DELETE /auth/devices/d-this': () => ((signedIn = false), new Response(null, { status: 204 })),
    });
    inAuth(<TrustedDevicesCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop trusting this browser' }));
    await waitFor(() => expect(count('GET /auth/me')).toBeGreaterThanOrEqual(2));
    expect(count('POST /auth/reauth')).toBe(0);
  });
});

describe('recovery from the sign-in page', () => {
  it('resets the password with a code and signs in; failures show the generic message', async () => {
    let attempts = 0;
    const { calls } = mockFetch({
      'GET /auth/me': () => apiError(401, 'unauthorized', 'Authentication is required.'),
      'POST /auth/recover': () =>
        ++attempts === 1
          ? apiError(401, 'invalid_recovery', 'The email or recovery code is incorrect.')
          : json({ expiresAt: '2026-12-31T00:00:00.000Z', user: { ...user, recoveryNoticeAt: '2026-12-01T00:00:00.000Z' } }),
    });
    inAuth(<SignInPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Forgot your password? Use a recovery code' }));
    expect(screen.getByRole('heading', { name: 'Reset your password' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'owner@example.test' } });
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'abcde-fghjk-mnpqr-stvwx' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'a brand new passphrase' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reset password and sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The email or recovery code is incorrect.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password and sign in' }));
    await waitFor(() => expect(attempts).toBe(2));
    expect(calls.filter((c) => c.key === 'POST /auth/recover').map((c) => c.body)).toEqual([
      { email: 'owner@example.test', code: 'abcde-fghjk-mnpqr-stvwx', newPassword: 'a brand new passphrase' },
      { email: 'owner@example.test', code: 'abcde-fghjk-mnpqr-stvwx', newPassword: 'a brand new passphrase' },
    ]);
    expectNoClientStorage();
  });
});

describe('RecoveryNotice', () => {
  it('appears while the notice is set, and is acknowledged once', async () => {
    let notice: string | null = '2026-12-01T00:00:00.000Z';
    const { count } = mockFetch({
      'GET /auth/me': () => json({ user: { ...user, recoveryNoticeAt: notice } }),
      'POST /auth/recovery-notice/acknowledge': () => ((notice = null), new Response(null, { status: 204 })),
    });
    inAuth(<RecoveryNotice />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Your password was reset with a recovery code');
    fireEvent.click(within(alert).getByRole('button', { name: 'I understand' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(count('POST /auth/recovery-notice/acknowledge')).toBe(1);
  });
});
