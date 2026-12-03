import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, json, mockFetch, status } from '../test/helpers';
import { ConversationPage } from './ConversationPage';

// F4: conversation list, switching, new conversation, delta sync and deletion. Synthetic data only.
const summary = (id: string, title: string, lastSeq: number, updatedAt: string) => ({ id, title, createdAt: '2026-12-01T09:00:00.000Z', updatedAt, messageCount: lastSeq, lastSeq });
const msg = (id: string, seq: number, role: 'user' | 'assistant', content: string) => ({ id, seq, role, content, createdAt: `2026-12-01T09:00:0${seq}.000Z`, complete: true });
const delta = (conversationId: string, messages: ReturnType<typeof msg>[]) => ({ conversationId, messages, lastSeq: messages.at(-1)?.seq ?? 0, hasMore: false });

const A = summary('conv-a', 'Trip planning', 2, '2026-12-02T10:00:00.000Z');
const B = summary('conv-b', 'Budget review', 2, '2026-12-01T10:00:00.000Z');
const select = () => screen.getByLabelText('Conversation', { selector: 'select' }) as HTMLSelectElement;
const syncStatus = () => screen.getByRole('status', { name: /^Sync status:/ });

describe('F4 conversations: list, switch, new', () => {
  it('opens the most recent conversation, lists the others by title, and switches between them', async () => {
    mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: [A, B] }),
      'GET /assistant/conversations/conv-a/messages': () => json(delta('conv-a', [msg('a1', 1, 'user', 'Plan the trip'), msg('a2', 2, 'assistant', 'Here is a plan, Sir.')])),
      'GET /assistant/conversations/conv-b/messages': () => json(delta('conv-b', [msg('b1', 1, 'user', 'Review the budget'), msg('b2', 2, 'assistant', 'The budget is balanced, Sir.')])),
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Here is a plan, Sir.')).toBeTruthy();
    expect(select().value).toBe('conv-a');
    expect(within(select()).getAllByRole('option').map((o) => o.textContent)).toEqual(['New conversation', 'Trip planning', 'Budget review']);
    await waitFor(() => expect(syncStatus().textContent).toContain('Up to date'));

    fireEvent.change(select(), { target: { value: 'conv-b' } });
    expect(await screen.findByText('The budget is balanced, Sir.')).toBeTruthy();
    expect(screen.queryByText('Here is a plan, Sir.')).toBeNull(); // the threads never mix

    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    await waitFor(() => expect(select().value).toBe(''));
    expect(screen.queryByText('The budget is balanced, Sir.')).toBeNull();
    expect(screen.getByText('Your conversation will live here')).toBeTruthy();
  });
});

describe('F4 sync: other devices, interruptions, recovery', () => {
  it('pulls only what is new since its last sequence number when the window regains focus, without duplicates', async () => {
    let server = [msg('a1', 1, 'user', 'Plan the trip'), msg('a2', 2, 'assistant', 'Here is a plan, Sir.')];
    const { calls } = mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: [A] }),
      'GET /assistant/conversations/conv-a/messages': (call) => {
        const after = Number(new URLSearchParams(call.search).get('after'));
        return json(delta('conv-a', server.filter((m) => m.seq > after)));
      },
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Here is a plan, Sir.')).toBeTruthy();
    // Another device continues the conversation.
    server = [...server, msg('a3', 3, 'user', 'Add a museum day'), msg('a4', 4, 'assistant', 'Added, Sir.')];
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findByText('Added, Sir.')).toBeTruthy();
    await act(async () => void window.dispatchEvent(new Event('focus'))); // a second sync finds nothing new
    await waitFor(() => expect(syncStatus().textContent).toContain('Up to date'));
    expect(screen.getAllByText('Added, Sir.')).toHaveLength(1);
    // The cursor advances: everything first, then only what is newer than the last sequence number seen.
    const cursors = calls.filter((c) => c.key === 'GET /assistant/conversations/conv-a/messages').map((c) => new URLSearchParams(c.search).get('after'));
    expect(cursors).toEqual(['0', '2', '4']);
  });

  it('shows "not synced" when the server cannot be reached, and recovers on retry', async () => {
    let down = false;
    mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => (down ? apiError(503, 'unavailable', 'Unavailable.') : json({ conversations: [A] })),
      'GET /assistant/conversations/conv-a/messages': () => (down ? apiError(503, 'unavailable', 'Unavailable.') : json(delta('conv-a', [msg('a1', 1, 'user', 'Plan the trip')]))),
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Plan the trip')).toBeTruthy();
    down = true;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(syncStatus().textContent).toContain('Not synced: will retry'));
    expect(screen.getByText('Plan the trip')).toBeTruthy(); // nothing shown is lost
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    await waitFor(() => expect(syncStatus().textContent).toContain('Up to date'));
  });
});

describe('F4 deletion', () => {
  it('asks for confirmation, then for the password when needed, and only then deletes', async () => {
    let fresh = false;
    let deleted = false;
    const { calls, count } = mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: deleted ? [] : [A] }),
      'GET /assistant/conversations/conv-a/messages': () => json(delta('conv-a', [msg('a1', 1, 'user', 'Plan the trip')])),
      'DELETE /assistant/conversations/conv-a': () => (fresh ? ((deleted = true), new Response(null, { status: 204 })) : apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 })),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Plan the trip')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this conversation?' });
    expect(count('DELETE /assistant/conversations/conv-a')).toBe(0); // nothing sent before confirming
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('The conversation was deleted.')).toBeTruthy();
    expect(screen.queryByText('Plan the trip')).toBeNull();
    expect(calls.find((c) => c.key === 'POST /auth/reauth')!.body).toEqual({ password: 'correct horse battery staple' });
  });

  it('"Keep it" deletes nothing', async () => {
    const { count } = mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: [A] }),
      'GET /assistant/conversations/conv-a/messages': () => json(delta('conv-a', [msg('a1', 1, 'user', 'Plan the trip')])),
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Plan the trip')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(count('DELETE /assistant/conversations/conv-a')).toBe(0);
  });
});
