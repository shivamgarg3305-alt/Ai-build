// Principle 25 web groundwork: roles are listed with their real state; a role is sent with the message.
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendMessage } from '../lib/api';
import { SpecialistPicker } from './SpecialistPicker';

const role = (id: string, label: string, state: 'available' | 'unavailable') => ({
  id, version: '1.0.0', label, responsibility: `Synthetic ${label} role.`, contextSources: ['records'], output: 'answer', canAct: false,
  routing: { provider: 'gemini', state, reason: state === 'unavailable' ? 'AI is not active (disabled).' : null }, testedWithRealProvider: false,
});
afterEach(() => vi.unstubAllGlobals());

describe('Principle 25: specialist picker', () => {
  it('never presents an unavailable or untested role as working', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ notice: 'Synthetic notice', specialists: [role('general', 'EVIE (general)', 'unavailable'), role('research', 'Research', 'unavailable')] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    render(<SpecialistPicker value="research" onChange={() => undefined} />);
    expect(await screen.findByRole('option', { name: 'Research (unavailable)' })).toBeTruthy();
    const text = screen.getByRole('group', { name: 'Specialist role' }).textContent!;
    expect(text).toContain('Unavailable: AI is not active (disabled).');
    expect(text).toContain('Not yet tested with a real AI provider.');
    expect(text).toContain('It cannot act or change settings.');
  });

  it('sends the chosen role with the message', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await sendMessage('Synthetic', null, 'req-12345678', undefined, 'planning').catch(() => undefined);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toEqual({ message: 'Synthetic', clientRequestId: 'req-12345678', specialist: 'planning' });
  });
});
