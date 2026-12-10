import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { json, mockFetch } from '../test/helpers';
import { ConversationSearch } from './ConversationSearch';
import { sourcesText } from './MessageBubble';

// R5 (docs/REASONING.md): what a reply drew on, and the owner's conversation search. Synthetic data only.
describe('Reply sources', () => {
  it('says what a reply drew on, in words, and nothing when it drew on nothing', () => {
    expect(sourcesText({ memories: ['m1', 'm2'], lifeRecords: ['e1'], conversations: [{ conversationId: 'c', messageId: 'x', seq: 1 }] })).toBe(
      'Drew on 2 memories, 1 life record, 1 message from an earlier conversation. EVIE can still be wrong about them.',
    );
    expect(sourcesText({ memories: [], lifeRecords: [], conversations: [] })).toBeNull();
    expect(sourcesText(undefined)).toBeNull();
  });
});

describe('Conversation search', () => {
  it('searches, lists who said what, and opens the conversation', async () => {
    const { calls } = mockFetch({
      'GET /assistant/search': () => json({ hits: [{ conversationId: 'c1', conversationTitle: 'Synthetic garden', messageId: 'm1', seq: 1, role: 'user', snippet: 'Synthetic: the shed needs a new roof', createdAt: '2026-12-10T09:00:00.000Z' }], limited: false }),
    });
    const onOpen = vi.fn();
    render(<ConversationSearch onOpen={onOpen} disabled={false} />);
    fireEvent.click(screen.getByText('Search conversations'));
    fireEvent.change(screen.getByLabelText('Words to find'), { target: { value: 'shed roof' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const list = await screen.findByRole('list', { name: 'Search results' });
    expect(within(list).getByText('You: Synthetic: the shed needs a new roof')).toBeTruthy();
    expect(calls[0]!.key).toBe('GET /assistant/search');
    fireEvent.click(within(list).getByRole('button', { name: /Synthetic garden/ }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('c1'));
  });
});
