import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { apiError, json, mockFetch } from '../test/helpers';
import { MemoryPage } from './MemoryPage';

// F5: the memory vault page. Synthetic data only.
const version = (content: string, over: Record<string, unknown> = {}) => ({
  version: 1, content, change: 'created', reason: null, erased: false, recordedAt: '2026-12-01T10:00:00.000Z', eventTime: null,
  evidence: { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'stated by the owner in EVIE' }, conversationId: null, messageId: null, basis: [] },
  ...over,
});
const memory = (id: string, content: string, over: Record<string, unknown> = {}) => ({
  id, category: 'fact', status: 'active', content, subject: null, attribute: null, excludedFromRetrieval: false, sharing: 'private', version: 1,
  current: version(content), conflicts: [], createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', erasedAt: null, ...over,
});
const reauthRequired = () => apiError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: 600 });

describe('Memory page (F5)', () => {
  it('lists memories with their provenance and contradictions, and EVIE suggestions separately', async () => {
    mockFetch({
      'GET /memories': () => json({ memories: [
        memory('m1', 'Blood type is O+', { conflicts: ['m2'] }),
        memory('c1', 'My favourite tea is masala chai', { status: 'candidate', current: version('My favourite tea is masala chai', { change: 'captured', evidence: { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'conversation conv-1' }, conversationId: 'conv-1', messageId: 'msg-1', basis: [] } }) }),
      ] }),
    });
    render(<MemoryPage />);
    const memories = await screen.findByRole('list', { name: 'Memories' });
    expect(within(memories).getByText('Blood type is O+')).toBeTruthy();
    expect(within(memories).getByText(/you said so · confidence high · stated by the owner in EVIE/)).toBeTruthy();
    expect(within(memories).getByText('Contradicts 1 other memory.')).toBeTruthy();
    const suggested = screen.getByRole('list', { name: 'Suggested memories' });
    expect(within(suggested).getByText('My favourite tea is masala chai')).toBeTruthy();
    expect(within(suggested).getByText(/conversation conv-1/)).toBeTruthy();
    expect(within(memories).queryByText('My favourite tea is masala chai')).toBeNull();
  });

  it('says so when an encrypted search reached its limit (F10.8), and says nothing otherwise', async () => {
    let limited = true;
    mockFetch({ 'GET /memories': () => json({ memories: [memory('m1', 'Synthetic recent memory')], ...(limited ? { limited: true } : {}) }) });
    const { unmount } = render(<MemoryPage />);
    expect(await screen.findByText(/covered only your most recent memories/)).toBeTruthy();
    expect(screen.getByText('Synthetic recent memory')).toBeTruthy();
    unmount();
    limited = false;
    render(<MemoryPage />);
    await screen.findByText('Synthetic recent memory');
    expect(screen.queryByText(/covered only your most recent memories/)).toBeNull();
  });

  it('confirms and rejects suggestions, corrects with a reason, and searches by keyword', async () => {
    const { calls } = mockFetch({
      'GET /memories': () => json({ memories: [memory('m1', 'Lives in Pune'), memory('c1', 'I prefer aisle seats', { status: 'candidate' })] }),
      'POST /memories/c1/confirm': () => json({ memory: { ...memory('c1', 'I prefer aisle seats'), versions: [] } }),
      'POST /memories/m1/corrections': () => json({ memory: { ...memory('m1', 'Lives in Nagpur', { version: 2 }), versions: [] } }),
    });
    render(<MemoryPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /memories/c1/confirm')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Correct: Lives in Pune' }));
    const form = screen.getByRole('form', { name: 'Correct this memory' });
    fireEvent.change(within(form).getByLabelText('Corrected memory'), { target: { value: 'Lives in Nagpur' } });
    fireEvent.change(within(form).getByLabelText('Why (optional)'), { target: { value: 'Moved in May' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /memories/m1/corrections')?.body).toEqual({ content: 'Lives in Nagpur', reason: 'Moved in May', expectedVersion: 1 }));
    fireEvent.change(screen.getByLabelText('Search memories'), { target: { value: 'pune' } });
    await waitFor(() => expect(calls.some((c) => c.key === 'GET /memories' && new URLSearchParams(c.search).get('q') === 'pune')).toBe(true));
  });

  it('marks a memory shareable with family after a password check, and private again (family legacy)', async () => {
    let fresh = false;
    let shared = false;
    const { calls } = mockFetch({
      'GET /memories': () => json({ memories: [memory('m1', 'Synthetic family recipe', { sharing: shared ? 'family' : 'private' })] }),
      'PUT /memories/m1/sharing': (call) => {
        const body = call.body as { sharing: string };
        if (body.sharing === 'family' && !fresh) return reauthRequired();
        shared = body.sharing === 'family';
        return json({ memory: { ...memory('m1', 'Synthetic family recipe', { sharing: shared ? 'family' : 'private' }), versions: [] } });
      },
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<MemoryPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark shareable with family: Synthetic family recipe' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Make private: Synthetic family recipe' })).toBeTruthy());
    expect(screen.getByText(/shareable with family/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make private: Synthetic family recipe' }));
    await waitFor(() => expect(calls.filter((c) => c.key === 'PUT /memories/m1/sharing').map((c) => c.body)).toEqual([{ sharing: 'family' }, { sharing: 'family' }, { sharing: 'private' }]));
  });

  it('deletes only after confirmation and a password check', async () => {
    let fresh = false;
    const { calls, count } = mockFetch({
      'GET /memories': () => json({ memories: [memory('m1', 'Synthetic friend Asha')] }),
      'DELETE /memories/m1': () => (fresh ? new Response(null, { status: 204 }) : reauthRequired()),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<MemoryPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete: Synthetic friend Asha' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this memory?' });
    expect(count('DELETE /memories/m1')).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    const form = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('The memory was deleted.')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'DELETE /memories/m1')).toHaveLength(2);
  });

  it('exports ENCRYPTED by default (passphrase typed twice), after a password check, and offers the file (F10.9)', async () => {
    let fresh = false;
    const createObjectURL = vi.fn((_b: Blob) => 'blob:synthetic');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const envelope = { format: 'evie-encrypted-export', formatVersion: 1, content: 'evie-memory-export', kdf: 'PBKDF2-SHA256', iterations: 600000, salt: 'c2FsdHNhbHRzYWx0c2FsdA', nonce: 'bm9uY2Vub25jZW5v', ciphertext: 'Y2lwaGVydGV4dA' };
    const { calls } = mockFetch({
      'GET /memories': () => json({ memories: [memory('m1', 'Synthetic fact')] }),
      'POST /memories/export': () => (fresh ? json(envelope) : reauthRequired()),
      'POST /auth/reauth': () => ((fresh = true), new Response(null, { status: 204 })),
    });
    render(<MemoryPage />);
    const form = await screen.findByRole('form', { name: 'Export memories (encrypted)' });
    const exportButton = within(form).getByRole('button', { name: 'Export (encrypted)' }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText('Export passphrase'), { target: { value: 'too short' } });
    expect(screen.getByText('At least 12 characters.')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Export passphrase'), { target: { value: 'synthetic export passphrase' } });
    fireEvent.change(within(form).getByLabelText('Repeat the passphrase'), { target: { value: 'synthetic export passphrasE' } });
    expect(screen.getByText('The passphrases differ.')).toBeTruthy();
    expect(exportButton.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText('Repeat the passphrase'), { target: { value: 'synthetic export passphrase' } });
    fireEvent.click(exportButton);
    const reauth = await screen.findByRole('form', { name: 'Confirm with your password' });
    fireEvent.change(within(reauth).getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(within(reauth).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/Encrypted export ready/)).toBeTruthy();
    expect(calls.filter((c) => c.key === 'POST /memories/export').at(-1)?.body).toEqual({ passphrase: 'synthetic export passphrase' });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await createObjectURL.mock.calls[0]![0].text()).format).toBe('evie-encrypted-export');
    expect(click).toHaveBeenCalledTimes(1);
    expect(calls.some((c) => c.key === 'POST /memories/export/plaintext')).toBe(false);
    click.mockRestore();
  });

  it('a readable export is a separate control: warned, and only with the confirmation phrase typed exactly (F10.9)', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:synthetic'), revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const exportDoc = { format: 'evie-memory-export', formatVersion: 1, exportedAt: '2026-12-03T12:00:00.000Z', ownerId: 'u1', memories: [{ ...memory('m1', 'Synthetic fact'), versions: [version('Synthetic fact')] }], sha256: 'a'.repeat(64) };
    const { calls } = mockFetch({
      'GET /memories': () => json({ memories: [memory('m1', 'Synthetic fact')] }),
      'POST /memories/export/plaintext': () => json(exportDoc),
    });
    render(<MemoryPage />);
    const form = await screen.findByRole('form', { name: 'Export memories without encryption' });
    expect(screen.getByText(/Anyone who obtains the file can read everything in it, permanently/)).toBeTruthy();
    const button = within(form).getByRole('button', { name: 'Export readable file' }) as HTMLButtonElement;
    fireEvent.change(within(form).getByLabelText(/to confirm/), { target: { value: 'export without encryption' } });
    expect(button.disabled).toBe(true); // not the exact phrase
    fireEvent.change(within(form).getByLabelText(/to confirm/), { target: { value: 'EXPORT WITHOUT ENCRYPTION' } });
    fireEvent.click(button);
    expect(await screen.findByText(/It is NOT encrypted/)).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /memories/export/plaintext')?.body).toEqual({ confirmation: 'EXPORT WITHOUT ENCRYPTION' });
    expect(screen.getByText('The export holds 1 memories with their full history.')).toBeTruthy();
    click.mockRestore();
  });
});
