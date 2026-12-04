import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, json, mockFetch } from '../test/helpers';
import { TasksPage } from './TasksPage';

const explanation = {
  intent: 'Delete a calendar event.',
  resourceLabel: 'Calendar: the synthetic sandbox (no real calendar, account or service)',
  executor: 'synthetic',
  changes: [{ label: 'Event deleted', value: 'Synthetic team lunch (e1)' }],
  reversible: false,
  reversibility: 'Irreversible: a deleted event cannot be restored.',
  risks: ['The event is gone for good once this runs.'],
};
const action = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  type: 'sandbox.calendar.delete_event',
  resource: 'calendar',
  origin: 'assistant',
  status: 'awaiting_approval',
  summary: 'Delete the sandbox calendar event "Synthetic team lunch"',
  payloadHash: 'f'.repeat(64),
  requires: ['execute', 'delete'],
  approval: null,
  errorCode: null,
  createdAt: '2026-12-03T12:00:00.000Z',
  updatedAt: '2026-12-03T12:00:00.000Z',
  expiresAt: '2026-12-10T12:00:00.000Z',
  purpose: 'Delete the event Synthetic team lunch',
  explanation,
  approvedAt: null,
  execution: null,
  resultSummary: null,
  ...over,
});
const plan = {
  request: 'Add an event called Team lunch on 2026-12-18 at 12:30',
  understood: true,
  outcome: 'A calendar event "Team lunch" on 2026-12-18 at 12:30.',
  category: 'action',
  steps: [
    { kind: 'prepare', description: 'Prepare the action.', capability: 'prepare', resource: 'calendar', status: 'allowed' },
    { kind: 'approve', description: 'You review and approve it.', capability: null, resource: 'calendar', status: 'owner' },
    { kind: 'execute', description: 'EVIE runs it once.', capability: 'execute', resource: 'calendar', status: 'needs_permission' },
  ],
  requiredPermissions: [{ capability: 'prepare', resource: 'calendar', granted: true }, { capability: 'execute', resource: 'calendar', granted: false }],
  proposedAction: { type: 'sandbox.calendar.create_event', payload: { title: 'Team lunch', date: '2026-12-18', time: '12:30' }, payloadHash: 'e'.repeat(64), explanation: { ...explanation, intent: 'Create a calendar event.', reversible: true, reversibility: 'It can be deleted later.', risks: [] } },
  information: [],
  blockers: [],
};

describe('Tasks: the digital operator (F9)', () => {
  it('plans a request into separate steps with permissions and an explanation, and prepares it only on request', async () => {
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [] }),
      'GET /operator/sandbox': () => json({ items: [] }),
      'POST /operator/plan': () => json({ plan }),
      'POST /operator/prepare': () => json({ plan, action: action({ type: 'sandbox.calendar.create_event' }), duplicate: false }, 201),
    });
    render(<TasksPage />);
    fireEvent.change(await screen.findByLabelText('What should EVIE do?'), { target: { value: plan.request } });
    fireEvent.click(screen.getByRole('button', { name: 'Plan it' }));
    const steps = await screen.findByRole('list', { name: 'Steps' });
    expect(within(steps).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Prepare (EVIE may do this): Prepare the action.',
      'Your approval (only you): You review and approve it.',
      'Execute (needs your permission): EVIE runs it once.',
    ]);
    expect(screen.getByText('execute on calendar (not granted)')).toBeTruthy();
    expect(calls.some((c) => c.key === 'POST /operator/prepare')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Prepare for my approval' }));
    expect(await screen.findByText('Prepared. Review it below, then approve or reject it.')).toBeTruthy();
    const body = calls.find((c) => c.key === 'POST /operator/prepare')!.body as { request: string; clientRequestId: string };
    expect(body.request).toBe(plan.request);
    expect(body.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('shows what, why, where, the exact change, reversibility, permissions and risks before approval; approve and reject are separate; approval asks for the password and sends the exact payload hash', async () => {
    let fresh = false;
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [action()] }),
      'GET /operator/sandbox': () => json({ items: [] }),
      'POST /actions/a1/approve': () => (fresh ? json({ action: action({ status: 'approved' }) }) : apiError(403, 'reauth_required', 'Please enter your password again to continue.')),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<TasksPage />);
    const waiting = await screen.findByRole('list', { name: 'Actions waiting for you' });
    for (const text of ['Delete a calendar event.', 'Why: you asked, "Delete the event Synthetic team lunch"', 'Calendar: the synthetic sandbox (no real calendar, account or service)', 'Synthetic team lunch (e1)', 'No. Irreversible: a deleted event cannot be restored.', 'execute on calendar, delete on calendar', 'The event is gone for good once this runs.']) {
      expect(within(waiting).getByText(text)).toBeTruthy();
    }
    expect(within(waiting).getByRole('button', { name: 'Reject' })).toBeTruthy();
    fireEvent.click(within(waiting).getByRole('button', { name: 'Approve' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Approved. Start it when you are ready.')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'POST /actions/a1/approve').at(-1)!.body).toEqual({ payloadHash: 'f'.repeat(64) });
  });

  it('F10.12 (approval token): shows what, why, where, the exact change, reversibility, permissions and risks before approval; approve and reject are separate; approval asks for the password and sends the exact payload hash', async () => {
    let fresh = false;
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [action({ approvalToken: 'c'.repeat(64) })] }),
      'GET /operator/sandbox': () => json({ items: [] }),
      'POST /actions/a1/approve': () => (fresh ? json({ action: action({ status: 'approved' }) }) : apiError(403, 'reauth_required', 'Please enter your password again to continue.')),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<TasksPage />);
    const waiting = await screen.findByRole('list', { name: 'Actions waiting for you' });
    for (const text of ['Delete a calendar event.', 'Why: you asked, "Delete the event Synthetic team lunch"', 'Calendar: the synthetic sandbox (no real calendar, account or service)', 'Synthetic team lunch (e1)', 'No. Irreversible: a deleted event cannot be restored.', 'execute on calendar, delete on calendar', 'The event is gone for good once this runs.']) {
      expect(within(waiting).getByText(text)).toBeTruthy();
    }
    expect(within(waiting).getByRole('button', { name: 'Reject' })).toBeTruthy();
    fireEvent.click(within(waiting).getByRole('button', { name: 'Approve' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Approved. Start it when you are ready.')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'POST /actions/a1/approve').at(-1)!.body).toEqual({ approvalToken: 'c'.repeat(64) });
  });

  it('shows the history with statuses, times and reasons, and asks the owner to reconcile an uncertain outcome without retrying it', async () => {
    const execution = { id: 'x', state: 'uncertain', startedAt: '2026-12-03T12:02:00.000Z', finishedAt: null, outcomeCode: 'executor_error', reconciliationRequired: true };
    const uncertain = action({ id: 'a2', status: 'executing', summary: 'Add the preference: "Use metric units."', approvedAt: '2026-12-03T12:01:00.000Z', execution });
    const { calls } = mockFetch({
      'GET /actions': () => json({ actions: [uncertain, action({ id: 'a3', status: 'cancelled', errorCode: 'permission_changed' })] }),
      'GET /operator/sandbox': () => json({ items: [{ id: 's1', kind: 'event', title: 'Synthetic team lunch', date: '2026-12-18', time: '12:30', status: 'active', createdAt: 'x' }] }),
      'POST /actions/a2/reconcile': () => json({ action: { ...uncertain, status: 'failed', errorCode: 'reconciled_not_completed', execution: { ...execution, state: 'reconciled_not_completed', reconciliationRequired: false } } }),
    });
    render(<TasksPage />);
    const history = await screen.findByRole('list', { name: 'Action history' });
    expect(within(history).getByText('Running')).toBeTruthy();
    expect(within(history).getByText('Cancelled')).toBeTruthy();
    expect(within(history).getByText('Reason: permission changed')).toBeTruthy();
    expect(within(history).getByText('Needs your check: the outcome is unknown.')).toBeTruthy();
    const check = screen.getByRole('list', { name: 'Actions needing reconciliation' });
    expect(within(check).getByText(/It will/).textContent).toMatch(/It will not try again/);
    fireEvent.click(within(check).getByRole('button', { name: 'It did not happen' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /actions/a2/reconcile')?.body).toEqual({ outcome: 'not_completed' }));
    expect(screen.getByRole('list', { name: 'Sandbox items' }).textContent).toContain('Event: Synthetic team lunch, 2026-12-18 12:30');
  });
});
