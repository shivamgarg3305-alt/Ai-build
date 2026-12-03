import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json, mockFetch } from '../test/helpers';
import { SecurityCard } from './SecurityCard';

// F10.3: the web app shows the encryption key STATUS only. The recovery-key ceremonies are host-side (never here).
const status = (encryption: Record<string, unknown>) => ({
  generatedAt: '2026-12-03T12:00:00.000Z',
  audit: { status: 'verified', entries: 3, failureCount: 0 },
  keys: [],
  sessions: { active: 1 },
  devices: { active: 0 },
  permissions: { enabled: 0, disabled: 0 },
  actions: { awaitingApproval: 0, approved: 0, executing: 0 },
  switches: [],
  warnings: [],
  encryption,
});

describe('SecurityCard encryption status (F10.3)', () => {
  it('points to the host command when keys are not set up, and offers no way to enter or reveal a recovery key', async () => {
    mockFetch({ 'GET /security/status': () => json(status({ initialised: false, healthy: false, problem: null, keyVersions: 0, wrappingKeyConfigured: false, recoveryGeneration: null, lastRecoveryCheckAt: null })) });
    render(<SecurityCard />);
    expect(await screen.findByText('Not set up (set up on the server: npm run security:recovery-key -- setup)')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByLabelText(/recovery key/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /recovery key|encryption/i })).toBeNull();
  });

  it('shows healthy keys with the date of the last recovery-key check, and an unhealthy state plainly', async () => {
    mockFetch({ 'GET /security/status': () => json(status({ initialised: true, healthy: true, problem: null, keyVersions: 3, wrappingKeyConfigured: true, recoveryGeneration: 1, lastRecoveryCheckAt: '2026-12-03T12:00:00.000Z' })) });
    const { unmount } = render(<SecurityCard />);
    expect(await screen.findByText(/^Healthy, 3 key versions\. Recovery key last checked /)).toBeTruthy();
    unmount();
    mockFetch({ 'GET /security/status': () => json(status({ initialised: true, healthy: false, problem: 'no_usable_server_copy', keyVersions: 3, wrappingKeyConfigured: true, recoveryGeneration: 1, lastRecoveryCheckAt: null })) });
    render(<SecurityCard />);
    expect(await screen.findByText('NOT healthy (no_usable_server_copy)')).toBeTruthy();
  });
});
