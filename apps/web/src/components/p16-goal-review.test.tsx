// Principle 16 web view: groups from the server as recorded; recording a review posts the owner's observations.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GOAL_REVIEW_NOTICE } from '@assistant/shared';
import { GoalReviewPanel } from './GoalReviewPanel';

const goal = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, horizon: 'daily', period: '2026-12-11', state: 'active', progress: null, updates: [], ...extra });
const REVIEW = {
  kind: 'daily', period: '2026-12-11', timeZone: 'UTC', today: '2026-12-11', notice: GOAL_REVIEW_NOTICE,
  groups: {
    completed: [goal('a', 'Synthetic stretch', { state: 'completed', progress: 100, updates: [{ version: 2, change: 'state', note: 'Synthetic done', progress: 100, state: 'completed', recordedAt: '2026-12-11T08:00:00.000Z', localDate: '2026-12-11' }] })],
    ongoing: [goal('b', 'Synthetic reading')],
    notCompletedInPeriod: [], paused: [], cancelled: [],
  },
};

afterEach(() => vi.unstubAllGlobals());

describe('Principle 16: goal review panel', () => {
  it('shows recorded groups and progress as reported, and records a review with observations', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const body = url.includes('/goals/reviews') ? (init?.method === 'POST' ? { review: {} } : { reviews: [] }) : REVIEW;
      return new Response(JSON.stringify(body), { status: init?.method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } });
    }));
    render(<GoalReviewPanel />);
    const completed = (await screen.findByRole('list', { name: 'Completed' })).textContent!;
    expect(completed).toContain('Synthetic stretch');
    expect(completed).toContain('100% (your report)');
    expect(completed).toContain('2026-12-11: state completed (Synthetic done)');
    expect(screen.getByRole('list', { name: 'Ongoing' }).textContent).toContain('progress not reported');
    expect(screen.getByText(/Not completed in its period \(0\)/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Your observations (optional)'), { target: { value: 'Synthetic calm day' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record review' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.url).toBe('/api/v1/goals/reviews');
    expect(JSON.parse(String(post.init!.body))).toMatchObject({ kind: 'daily', period: '2026-12-11', observations: 'Synthetic calm day' });
  });
});
