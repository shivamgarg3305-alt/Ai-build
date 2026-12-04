import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, json, mockFetch } from '../test/helpers';
import { PendingActionsCard, PermissionsCard } from './PermissionsCard';

const reauthRequired = () => apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 });
const HASH = 'a'.repeat(64);
const action = (over: Record<string, unknown> = {}) => ({
  id: 'act-1', type: 'preference.add', resource: 'preferences', origin: 'owner', status: 'awaiting_approval', summary: 'Add the preference: "Use metric units."',
  payloadHash: HASH, requires: ['execute'], approval: null, errorCode: null,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', expiresAt: '2026-12-08T10:00:00.000Z', ...over,
});

describe('PermissionsCard (F2.6)', () => {
  it('shows every capability off by default, and turning one on asks for the password first, then sends only that change', async () => {
    let granted = false;
    let fresh = false;
    const { calls } = mockFetch({
      'GET /permissions': () => json({ permissions: granted ? [{ id: 'p1', capability: 'prepare', resource: 'preferences', state: 'enabled', version: 1, updatedAt: '2026-12-01T10:00:00.000Z' }] : [] }),
      'PUT /permissions': () => (fresh ? ((granted = true), json({ permission: {}, changed: true })) : reauthRequired()),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<PermissionsCard />);
    const toggle = await screen.findByRole('button', { name: 'Prepare preferences: off' });
    expect(screen.queryAllByRole('button', { pressed: true })).toHaveLength(0); // default deny
    fireEvent.click(toggle);
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('button', { name: 'Prepare preferences: on' })).toBeTruthy();
    const puts = calls.filter((c) => c.key === 'PUT /permissions');
    expect(puts.at(-1)!.body).toEqual({ capability: 'prepare', resource: 'preferences', state: 'enabled' });
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1); // nothing else was turned on
  });
});

describe('PendingActionsCard (F2.6)', () => {
  it('approves exactly the payload shown (by its hash), then runs it with that approval', async () => {
    let current = action();
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [current] }),
      'POST /actions/act-1/approve': () => ((current = action({ status: 'approved', approval: { id: '11111111-1111-4111-8111-111111111111', expiresAt: '2026-12-01T10:10:00.000Z' } })), json({ action: current })),
      'POST /actions/act-1/execute': () => ((current = action({ status: 'completed' })), json({ action: current })),
    });
    render(<PendingActionsCard />);
    expect(await screen.findByText('Add the preference: "Use metric units."')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }));
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /actions/act-1/approve')!.body).toEqual({ payloadHash: HASH });
    expect(calls.find((c) => c.key === 'POST /actions/act-1/execute')!.body).toEqual({ approvalId: '11111111-1111-4111-8111-111111111111' });
  });

  it('F10.12: approves by the single-use approval token when the server sends one (never the hash then)', async () => {
    const TOKEN = 'b'.repeat(64);
    let current = action({ approvalToken: TOKEN });
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [current] }),
      'POST /actions/act-1/approve': () => ((current = action({ status: 'approved', approvalToken: null, approval: { id: '11111111-1111-4111-8111-111111111111', expiresAt: '2026-12-01T10:10:00.000Z' } })), json({ action: current })),
    });
    render(<PendingActionsCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('button', { name: 'Run now' })).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /actions/act-1/approve')!.body).toEqual({ approvalToken: TOKEN });
  });

  it('marks assistant suggestions, and a rejection sends no approval', async () => {
    let current = action({ origin: 'assistant' });
    const { count } = mockFetch({
      'GET /actions': () => json({ actions: current.status === 'awaiting_approval' ? [current] : [] }),
      'POST /actions/act-1/reject': () => ((current = action({ status: 'rejected' })), json({ action: current })),
    });
    render(<PendingActionsCard />);
    expect(await screen.findByText('Suggested by EVIE')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(screen.getByText('Nothing is waiting for your approval.')).toBeTruthy());
    expect(count('POST /actions/act-1/approve')).toBe(0);
  });
});
