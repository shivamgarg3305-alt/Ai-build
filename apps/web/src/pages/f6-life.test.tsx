import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { apiError, json, mockFetch } from '../test/helpers';
import { LifePage } from './LifePage';

// F6: the Life page (timeline and knowledge graph). Synthetic data only.
const evidence = (over: Record<string, unknown> = {}) => ({
  kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'stated by the owner in EVIE' }, basis: [],
  label: 'owner-stated; source: the owner; when it happened: unknown; recorded: 2026-12-01; confidence: high', ...over,
});
const version = (title: string, over: Record<string, unknown> = {}) => ({
  version: 1, title, details: {}, note: null, evidence: evidence(), effectiveTime: null, recordedAt: '2026-12-01T10:00:00.000Z', change: 'created', erased: false, ...over,
});
const entity = (id: string, type: string, title: string, over: Record<string, unknown> = {}) => ({
  id, type, status: 'active', title, excludedFromRetrieval: false, sharing: 'private', version: 1, current: version(title),
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', erasedAt: null, ...over,
});
const detail = (e: ReturnType<typeof entity>, over: Record<string, unknown> = {}) => ({
  ...e, versions: [e.current], states: [{ ...e.current, correctedBy: [], current: true }], links: [], relatedDecisions: [], asOf: null, ...over,
});
const item = (id: string, title: string, time: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  key: `entity:${id}:1`, source: 'entity', id, type: 'event', title, change: 'created', version: 1, current: true, corrected: false,
  time: { end: null, ...time }, sortKey: '2019-01-01T00:00:00.000Z', approximate: time['precision'] === 'approximate',
  recordedAt: '2026-12-01T10:00:00.000Z', evidence: evidence(), status: 'active', excludedFromRetrieval: false, ...over,
});
const emptyTimeline = { items: [], undated: [], unplacedMemories: 0 };

describe('Life page (F6)', () => {
  it('shows the timeline in order with approximate and unknown dates said plainly, and earlier states marked', async () => {
    mockFetch({
      'GET /life/timeline': () => json({
        items: [
          item('e1', 'Synthetic graduation', { value: '2015', precision: 'year' }),
          item('e2', 'Synthetic school trip', { value: '2016', precision: 'approximate' }),
          item('p1', 'Prefers coffee', { value: '2017', precision: 'year' }, { type: 'preference', current: false }),
          item('m1', 'Synthetic first job', { value: '2018-03', precision: 'month' }, { source: 'memory', type: 'event', change: 'memory' }),
        ],
        undated: [entity('x1', 'person', 'Synthetic friend Ravi')],
        unplacedMemories: 2,
      }),
      'GET /life/entities': () => json({ entities: [] }),
    });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    const tl = await screen.findByRole('list', { name: 'Timeline' });
    const rows = within(tl).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent?.slice(0, 40))).toEqual([
      expect.stringContaining('2015Synthetic graduation'),
      expect.stringContaining('around 2016Synthetic school trip'),
      expect.stringContaining('2017Prefers coffee'),
      expect.stringContaining('2018-03Synthetic first job'),
    ]);
    expect(within(rows[2]!).getByText(/earlier, not current/)).toBeTruthy();
    expect(within(rows[3]!).getByText(/Memory \(event\)/)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Date unknown' })).getByText('Synthetic friend Ravi')).toBeTruthy();
    expect(screen.getByText('2 memories have times that cannot be read as a date; see Memory.')).toBeTruthy();
  });

  it('filters the timeline by type, period and keyword', async () => {
    const { calls } = mockFetch({ 'GET /life/timeline': () => json(emptyTimeline), 'GET /life/entities': () => json({ entities: [] }) });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    await screen.findByText('Nothing on the timeline');
    fireEvent.change(screen.getByLabelText('Type filter'), { target: { value: 'decision' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2020-01-01' } });
    fireEvent.change(screen.getByLabelText('Search the timeline'), { target: { value: 'flat' } });
    await waitFor(() => {
      const last = new URLSearchParams(calls.filter((c) => c.key === 'GET /life/timeline').at(-1)!.search);
      expect([last.get('type'), last.get('from'), last.get('q')]).toEqual(['decision', '2020-01-01', 'flat']);
    });
  });

  it('records a goal with a horizon and an honest unknown date', async () => {
    const goal = entity('g1', 'goal', 'Run a synthetic marathon', { current: version('Run a synthetic marathon', { details: { horizon: 'long', goalState: 'active' } }) });
    const { calls } = mockFetch({
      'GET /life/timeline': () => json(emptyTimeline),
      'GET /life/entities': () => json({ entities: [] }),
      'POST /life/entities': () => json({ entity: detail(goal) }, 201),
    });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    const form = await screen.findByRole('form', { name: 'Record something' });
    fireEvent.change(within(form).getByLabelText('Type'), { target: { value: 'goal' } });
    fireEvent.change(within(form).getByLabelText('Horizon'), { target: { value: 'long' } });
    fireEvent.change(within(form).getByLabelText(/Record a person/), { target: { value: 'Run a synthetic marathon' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Record' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /life/entities')?.body).toEqual({ type: 'goal', title: 'Run a synthetic marathon', details: { horizon: 'long' } }));
    const panel = await screen.findByRole('region', { name: 'Record details' });
    expect(within(panel).getByText(/Goal · active · long term · no target date · progress not recorded/)).toBeTruthy();
  });

  it('inspects evidence and history, shows contradictions, records progress, and excludes from recall', async () => {
    const g = entity('g1', 'goal', 'Learn synthetic Portuguese', { current: version('Learn synthetic Portuguese', { details: { horizon: 'medium', goalState: 'active' } }) });
    const states = [
      { ...version('Learn synthetic Spanish', { effectiveTime: { value: '2020', precision: 'year', end: null } }), correctedBy: [], current: false },
      { ...version('Learn synthetic Portuguese', { version: 2, change: 'evolved', effectiveTime: { value: '2022', precision: 'approximate', end: null }, note: 'Moving to Lisbon' }), correctedBy: [], current: true },
    ];
    const link = {
      id: 'l1', relation: 'happened_at', status: 'active', note: null, supersedes: null, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
      from: { kind: 'entity', id: 'g1', title: 'Learn synthetic Portuguese', type: 'goal', status: 'active' },
      to: { kind: 'entity', id: 'p1', title: 'Synthetic Lisbon', type: 'place', status: 'active' },
      evidence: evidence({ kind: 'ai_interpretation', confidence: 'medium', source: null, label: 'AI interpretation, not verified; inferred from m1; confidence: medium' }),
      contradictions: [{ linkId: 'l2', reason: 'A different place is recorded for the same record.' }],
    };
    const { calls } = mockFetch({
      'GET /life/timeline': () => json(emptyTimeline),
      'GET /life/entities': () => json({ entities: [g] }),
      'GET /life/entities/g1': () => json({ entity: detail(g, { states, links: [link] }) }),
      'POST /life/entities/g1/versions': () => json({ entity: detail(g, { states }) }),
      'PUT /life/entities/g1/retrieval': () => new Response(null, { status: 204 }),
    });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Goals' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Learn synthetic Portuguese' }));
    const panel = await screen.findByRole('region', { name: 'Record details' });
    const history = within(panel).getByRole('list', { name: 'History' });
    expect(within(history).getAllByRole('listitem').map((li) => li.textContent?.split(' · ')[0])).toEqual([
      '2020: Learn synthetic Spanish (recorded, earlier)',
      'around 2022: Learn synthetic Portuguese (changed, current)',
    ]);
    const rel = within(panel).getByRole('list', { name: 'Relationships' });
    expect(within(rel).getByText(/AI interpretation, not verified/)).toBeTruthy();
    expect(within(rel).getByText('Contradiction: A different place is recorded for the same record.')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Record progress' }));
    const form = within(panel).getByRole('form', { name: 'Record a change' });
    fireEvent.change(within(form).getByLabelText(/Progress \(0 to 100/), { target: { value: '30' } });
    fireEvent.change(within(form).getByLabelText(/Evidence or reason/), { target: { value: 'Passed synthetic A2' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /life/entities/g1/versions')?.body).toEqual({ expectedVersion: 1, change: 'progress', details: { progress: 30 }, note: 'Passed synthetic A2' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Never recall' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /life/entities/g1/retrieval')?.body).toEqual({ excluded: true }));
  });

  it('shows related decisions without claiming causation', async () => {
    const d = entity('d1', 'decision', 'Synthetic decision to rent');
    mockFetch({
      'GET /life/timeline': () => json(emptyTimeline),
      'GET /life/entities': () => json({ entities: [d] }),
      'GET /life/entities/d1': () => json({ entity: detail(d, { relatedDecisions: [{ id: 'd0', title: 'Synthetic decision to move', reason: 'Both are linked to "Synthetic Pune".', effectiveTime: '2018' }] }) }),
    });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Decisions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic decision to rent' }));
    const panel = await screen.findByRole('region', { name: 'Record details' });
    expect(within(panel).getByText('This is not a claim that one caused another.', { exact: false })).toBeTruthy();
    expect(within(within(panel).getByRole('list', { name: 'Related decisions' })).getByText('Both are linked to "Synthetic Pune".')).toBeTruthy();
  });

  it('deletes a record only after confirmation and a password check', async () => {
    let fresh = false;
    const p = entity('x1', 'person', 'Synthetic cousin');
    const { calls, count } = mockFetch({
      'GET /life/timeline': () => json({ ...emptyTimeline, undated: [p] }),
      'GET /life/entities': () => json({ entities: [p] }),
      'GET /life/entities/x1': () => json({ entity: detail(p) }),
      'DELETE /life/entities/x1': () => (fresh ? new Response(null, { status: 204 }) : apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 })),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<MemoryRouter><LifePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic cousin' }));
    const panel = await screen.findByRole('region', { name: 'Record details' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this record?' });
    expect(count('DELETE /life/entities/x1')).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Deleted.')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'DELETE /life/entities/x1')).toHaveLength(2);
  });
});
