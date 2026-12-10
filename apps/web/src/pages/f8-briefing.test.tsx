import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json, mockFetch } from '../test/helpers';
import { TodayPage } from './TodayPage';

// F8 (docs/BRIEFING.md): the Today page. Synthetic data only.
const NOTICE = 'Built only from what is stored in EVIE, with the source and time of each item. Nothing here is generated or guessed: if a source is not available, it says so instead.';
const base = {
  date: '2026-12-14', timeZone: 'Europe/London', generatedAt: '2026-12-14T08:00:00.000Z', notice: NOTICE,
  sources: [{ id: 'mock_calendar.events', label: 'Mock calendar (synthetic): Calendar events', status: 'expired', included: true, reason: 'The connection has expired: this may be out of date.', lastImportAt: '2026-12-13T08:00:00.000Z' }],
  unavailable: [{ label: 'Mock notes (synthetic): Notes', reason: 'Not connected.' }],
  leftOut: { excluded: 1, quarantined: 1, unreadableDate: 0 },
  waiting: { approvals: 1, unreadNotifications: 0 },
};

describe('Today page (F8 briefing)', () => {
  it('shows each item with its source and times, cautions, what was left out and which sources are unavailable', async () => {
    mockFetch({
      'GET /briefing': () => json({ ...base, items: [
        { key: 'imported:r1', section: 'imported', title: 'Synthetic dentist check-up', time: { kind: 'at', at: '2026-12-14T09:30:00.000Z', local: '09:30' }, source: { label: 'Imported from Mock calendar (synthetic), item cal-1001', retrievedAt: '2026-12-13T08:00:00.000Z', recordedAt: null }, caution: 'The connection has expired: this may be out of date.' },
        { key: 'tasks:t1', section: 'tasks', title: 'Synthetic team lunch', time: { kind: 'local_time', local: '12:30' }, source: { label: 'EVIE task sandbox (event, synthetic)', retrievedAt: null, recordedAt: '2026-12-10T08:00:00.000Z' }, caution: null },
      ] }),
    });
    render(<TodayPage />);
    const items = await screen.findByRole('list', { name: 'Items' });
    expect(within(items).getByText('Synthetic dentist check-up')).toBeTruthy();
    expect(within(items).getByText(/Imported · Imported from Mock calendar \(synthetic\), item cal-1001 · retrieved/)).toBeTruthy();
    expect(within(items).getAllByText('The connection has expired: this may be out of date.')).toHaveLength(1);
    expect(within(items).getByText('12:30 (as entered)')).toBeTruthy();
    expect(screen.getByText(/1 excluded by you, 1 quarantined/)).toBeTruthy();
    expect(screen.getByText(/1 action for your approval/)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Not available' })).getByText('Mock notes (synthetic): Notes: not in this briefing. Not connected.')).toBeTruthy();
  });

  it('says plainly when nothing is recorded, without inventing anything', async () => {
    mockFetch({ 'GET /briefing': () => json({ ...base, items: [], leftOut: { excluded: 0, quarantined: 0, unreadableDate: 0 }, waiting: { approvals: 0, unreadNotifications: 0 } }) });
    render(<TodayPage />);
    expect(await screen.findByText('Nothing is recorded for 2026-12-14 in the sources EVIE can use.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Items' })).toBeNull();
  });
});
