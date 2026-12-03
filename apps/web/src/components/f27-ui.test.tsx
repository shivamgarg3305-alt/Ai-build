import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, json, mockFetch } from '../test/helpers';
import { SecurityCard } from './SecurityCard';

const sw = (name: string, label: string, over: Record<string, unknown> = {}) => ({ name, label, active: true, enabled: true, available: true, forcedOff: false, updatedAt: '2026-12-01T10:00:00.000Z', ...over });
const status = (over: Record<string, unknown> = {}) => ({
  generatedAt: '2026-12-01T10:00:00.000Z',
  audit: { status: 'verified', entries: 12, failureCount: 0 },
  keys: [
    { name: 'AUDIT_KEYS', purpose: 'Audit-chain HMAC', required: true, configured: true, ephemeral: false, versions: [{ id: 'a2', current: true, inUse: 3 }, { id: 'a1', current: false, inUse: 9 }], missingVersions: [] },
    { name: 'BOOTSTRAP_TOKEN', purpose: 'One-time owner registration', required: false, configured: false, ephemeral: false, versions: [], missingVersions: [] },
  ],
  sessions: { active: 2 },
  devices: { active: 1 },
  permissions: { enabled: 3, disabled: 1 },
  actions: { awaitingApproval: 1, approved: 0, executing: 0 },
  switches: [
    sw('action_execution', 'Approving and running actions'),
    sw('ai_responses', 'AI replies', { active: false, forcedOff: true }),
    sw('integrations', 'External integrations (not built)', { active: false, enabled: false, available: false }),
  ],
  warnings: [{ level: 'critical', code: 'audit_failed', message: 'The audit log failed verification (1 problem).' }],
  ...over,
});

describe('SecurityCard (F2.7)', () => {
  it('shows the status, key versions without values, warnings, and switches; unavailable or forced switches have no control', async () => {
    mockFetch({ 'GET /security/status': () => json(status()) });
    render(<SecurityCard />);
    expect(await screen.findByText('The audit log failed verification (1 problem).')).toBeTruthy();
    expect(screen.getByText('Critical')).toBeTruthy();
    expect(screen.getByText('Verified, 12 entries')).toBeTruthy();
    expect(screen.getByText('Set (a2, a1)')).toBeTruthy();
    expect(screen.getByText('Forced off by the server configuration.')).toBeTruthy();
    expect(screen.getByText('Not built yet: always off.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /AI replies/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /External integrations/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Switch off: Approving and running actions' })).toBeTruthy();
  });

  it('switching off asks for the password first, then sends exactly that switch', async () => {
    let fresh = false;
    let off = false;
    const { calls } = mockFetch({
      'GET /security/status': () => json(status({ switches: [sw('action_execution', 'Approving and running actions', { active: !off, enabled: !off })], warnings: [] })),
      'PUT /security/switches': () => (fresh ? ((off = true), json({ switch: {}, changed: true })) : apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 })),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<SecurityCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off: Approving and running actions' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Approving and running actions is now off.')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'PUT /security/switches').at(-1)!.body).toEqual({ name: 'action_execution', enabled: false });
    expect(await screen.findByRole('button', { name: 'Switch on: Approving and running actions' })).toBeTruthy();
  });
});
