// Principle 13 web view: values with support and dates; comparison only when given; no inferred text.
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVOLUTION_NOTICE } from '@assistant/shared';
import { EvolutionPanel } from './EvolutionPanel';

const entry = (version: number, value: string, support: string, current: boolean, extra: Record<string, unknown> = {}) => ({
  version, value, support, current, evidence: { kind: 'owner_stated', confidence: 'high', source: null }, effectiveTime: { value: String(2014 + version), precision: 'year' },
  recordedAt: '2026-12-11T00:00:00.000Z', change: version === 1 ? 'created' : 'evolved', reason: null, correctedBy: [], ...extra,
});
const DATA = {
  notice: EVOLUTION_NOTICE,
  limited: false,
  records: [
    { key: 'life:a', source: 'life', id: 'a', kind: 'preference', label: 'Synthetic city preference', status: 'active', excludedFromRetrieval: false, unconfirmed: false, contradictions: [],
      history: [entry(1, 'Synthetic big city', 'owner_confirmed', false), entry(2, 'Synthetic small town', 'owner_confirmed', true)],
      comparison: { kind: 'changed_over_time', earlier: entry(1, 'Synthetic big city', 'owner_confirmed', false), current: entry(2, 'Synthetic small town', 'owner_confirmed', true) },
      note: 'Recorded as a change that happened over time.' },
    { key: 'memory:b', source: 'memory', id: 'b', kind: 'preference', label: 'Synthetic walks', status: 'candidate', excludedFromRetrieval: true, unconfirmed: true, contradictions: [{ key: 'memory:c', value: 'Synthetic other' }],
      history: [entry(1, 'Synthetic evening walks', 'ai_interpretation', true)], comparison: null, note: 'Unconfirmed: proposed from a conversation.' },
  ],
};

afterEach(() => vi.unstubAllGlobals());

describe('Principle 13: preferences over time', () => {
  it('shows each value with its support and dates, comparisons only where given, and flags', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(DATA), { status: 200, headers: { 'content-type': 'application/json' } })));
    render(<EvolutionPanel />);
    expect(await screen.findByRole('list', { name: 'Preference and belief records' })).toBeTruthy();
    expect(screen.getByText(EVOLUTION_NOTICE)).toBeTruthy();
    expect(screen.getByText(/Earlier: "Synthetic big city" \(confirmed by you; true from 2015/)).toBeTruthy();
    expect(screen.getByText(/Now: "Synthetic small town"/)).toBeTruthy();
    expect(screen.getByText('unconfirmed')).toBeTruthy();
    expect(screen.getByText('not used by EVIE')).toBeTruthy();
    expect(screen.getByText(/AI interpretation \(not confirmed\)/)).toBeTruthy();
    expect(screen.getByText(/Contradicted by another record: "Synthetic other"/)).toBeTruthy();
    expect(screen.queryAllByText(/Earlier:/)).toHaveLength(1);
  });
});
