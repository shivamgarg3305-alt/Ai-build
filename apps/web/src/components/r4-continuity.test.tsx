import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { json, mockFetch } from '../test/helpers';
import { ContinuityCard } from './ContinuityCard';
import { ExportPanel } from './ExportPanel';
import { useSensitiveAction } from '../hooks/useSensitiveAction';
import { exportArchive, exportArchivePlaintext } from '../lib/api';

// R4 (docs/CONTINUITY.md): continuity and costs, and the whole-archive export. Synthetic data only.
const status = (over: Record<string, unknown> = {}) => ({
  checkedAt: '2026-12-10T09:00:00.000Z',
  storage: { databaseBytes: 2 * 1048576, host: { databaseFilesBytes: 3 * 1048576, fileStorageBytes: 0, backupBytes: 1048576 }, budgetBytes: 500 * 1048576, usedPercent: 0.4 },
  ai: { enabled: false, providerConfigured: false, today: { requests: 0, tokens: 0 }, last30Days: { requests: 0, tokens: 0 }, limits: { requestsPerDay: 200, tokensPerDay: 400000 } },
  paidServices: [],
  backups: { configured: true, complete: 2, lastBackupAt: '2026-12-09T09:00:00.000Z' },
  archive: { lastExportAt: null, lastImportAt: null, lastRestoreAt: null },
  warnings: [{ code: 'no_export', message: 'No export has been made yet: an export is the only copy that opens without this host (docs/ARCHIVE.md).' }],
  ...over,
});

describe('Continuity and costs (owner)', () => {
  it('shows what needs attention, storage against the budget, AI use and the latest backup', async () => {
    mockFetch({ 'GET /continuity/status': () => json(status()) });
    render(<ContinuityCard />);
    const region = await screen.findByRole('region', { name: 'Continuity and costs' });
    expect(within(region).getByText(/No export has been made yet/)).toBeTruthy();
    expect(within(region).getByText('2.0 MB of the 500 MB free-tier budget (0.4%)')).toBeTruthy();
    expect(within(region).getByText(/No paid service is used/)).toBeTruthy();
    expect(within(region).getByText(/Off\. Today 0 of 200 requests/)).toBeTruthy();
    expect(within(region).getByText(/\(2 complete\)/)).toBeTruthy();
  });

  it('says plainly when nothing needs attention, and when host sizes cannot be measured', async () => {
    mockFetch({ 'GET /continuity/status': () => json(status({ warnings: [], storage: { databaseBytes: 1024, host: null, budgetBytes: 500 * 1048576, usedPercent: 0 } })) });
    render(<ContinuityCard />);
    expect(await screen.findByText('Nothing needs attention.')).toBeTruthy();
    expect(screen.queryByText('On this host')).toBeNull();
  });
});

function ArchiveExport() {
  const flow = useSensitiveAction();
  return <ExportPanel what="whole archive" prefix="evie-archive" flow={flow} encrypted={exportArchive} plaintext={exportArchivePlaintext} />;
}

describe('Whole-archive export (owner)', () => {
  it('sends the passphrase to /archive/export and downloads the encrypted file', async () => {
    const created: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => (created.push(b), 'blob:x')) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const { calls } = mockFetch({
      'POST /archive/export': () => json({ format: 'evie-encrypted-export', formatVersion: 1, content: 'evie-archive', kdf: 'PBKDF2-SHA256', iterations: 600000, salt: 'AAAAAAAAAAAAAAAAAAAAAA', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' }),
    });
    render(<ArchiveExport />);
    fireEvent.change(screen.getByLabelText('Export passphrase'), { target: { value: 'synthetic archive passphrase' } });
    fireEvent.change(screen.getByLabelText('Repeat the passphrase'), { target: { value: 'synthetic archive passphrase' } });
    fireEvent.click(screen.getByRole('button', { name: 'Export (encrypted)' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /archive/export')).toBe(true));
    expect(calls.find((c) => c.key === 'POST /archive/export')!.body).toEqual({ passphrase: 'synthetic archive passphrase' });
    await waitFor(() => expect(created).toHaveLength(1));
    expect(await created[0]!.text()).toContain('"content": "evie-archive"');
  });
});
