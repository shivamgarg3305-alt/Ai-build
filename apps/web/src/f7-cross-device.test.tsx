import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthGate } from './components/AuthGate';
import { StatusBanner } from './components/StatusBanner';
import { AuthProvider } from './hooks/useAuth';
import { notifyUnauthorized } from './lib/session';
import { ConversationPage } from './pages/ConversationPage';
import { LifePage } from './pages/LifePage';
import { MemoryPage } from './pages/MemoryPage';
import { apiError, json, mockFetch, status } from './test/helpers';

// F7: one experience across devices. Synthetic data only. jsdom cannot emulate a phone: layout on real screens is
// covered (emulated) by e2e/mobile.spec.ts.
const setOnline = (online: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
};
afterEach(() => {
  vi.restoreAllMocks();
  // Nothing private may ever be kept in browser storage.
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(document.cookie).toBe('');
});

describe('F7 network status', () => {
  it('says plainly when the device is offline, without claiming that anything works offline, and clears when back', async () => {
    render(<StatusBanner />);
    expect(screen.queryByText(/You are offline/)).toBeNull();
    act(() => setOnline(false));
    const banner = await screen.findByText(/You are offline/);
    expect(banner.closest('p')!.textContent).toMatch(/Nothing is stored on this device/);
    act(() => setOnline(true));
    await waitFor(() => expect(screen.queryByText(/You are offline/)).toBeNull());
  });
});

const summary = (id: string, title: string | null, lastSeq: number) => ({ id, title, createdAt: '2026-12-01T09:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z', messageCount: lastSeq, lastSeq });
const msg = (id: string, seq: number, role: 'user' | 'assistant', content: string) => ({ id, seq, role, content, createdAt: `2026-12-01T09:00:0${seq}.000Z`, complete: true });

describe('F7 conversation sync across devices', () => {
  it('catches up the moment the connection returns, without waiting for the 30-second poll', async () => {
    let server = [msg('a1', 1, 'user', 'Plan the trip'), msg('a2', 2, 'assistant', 'Here is a plan, Sir.')];
    mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: [summary('conv-a', 'Trip planning', server.length)] }),
      'GET /assistant/conversations/conv-a/messages': (call) => {
        const after = Number(new URLSearchParams(call.search).get('after'));
        const messages = server.filter((m) => m.seq > after);
        return json({ conversationId: 'conv-a', messages, lastSeq: server.length, hasMore: false });
      },
    });
    render(<ConversationPage />);
    expect(await screen.findByText('Here is a plan, Sir.')).toBeTruthy();
    server = [...server, msg('a3', 3, 'user', 'Written on the phone'), msg('a4', 4, 'assistant', 'Seen on the laptop, Sir.')];
    await act(async () => void window.dispatchEvent(new Event('online')));
    expect(await screen.findByText('Seen on the laptop, Sir.')).toBeTruthy();
    expect(screen.getAllByText('Written on the phone')).toHaveLength(1);
  });

  it('renames with the title this device showed, and refuses to overwrite a rename made on another device', async () => {
    let title: string | null = 'Trip planning';
    const { calls } = mockFetch({
      'GET /assistant/ai/status': () => json(status()),
      'GET /assistant/conversations': () => json({ conversations: [summary('conv-a', title, 0)] }),
      'GET /assistant/conversations/conv-a/messages': () => json({ conversationId: 'conv-a', messages: [], lastSeq: 0, hasMore: false }),
      'PATCH /assistant/conversations/conv-a': (call) => {
        const body = call.body as { title: string; expectedTitle: string | null };
        if (body.expectedTitle !== title) return apiError(409, 'stale_version', 'This conversation was renamed on another device. Your new name was not saved.');
        title = body.title;
        return new Response(null, { status: 204 });
      },
    });
    render(<ConversationPage />);
    await waitFor(() => expect((screen.getByLabelText('Conversation', { selector: 'select' }) as HTMLSelectElement).value).toBe('conv-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    // Meanwhile the phone renames it.
    title = 'Renamed on the phone';
    fireEvent.change(screen.getByLabelText('New name'), { target: { value: 'Laptop name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/renamed on another device/)).toBeTruthy();
    expect(calls.find((c) => c.key === 'PATCH /assistant/conversations/conv-a')?.body).toEqual({ title: 'Laptop name', expectedTitle: 'Trip planning' });
    expect(title).toBe('Renamed on the phone'); // the newer name stands
    expect(await screen.findByRole('option', { name: 'Renamed on the phone' })).toBeTruthy(); // and this device now shows it
    expect((screen.getByLabelText('New name') as HTMLInputElement).value).toBe('Laptop name'); // the owner's text is kept
    // Saving again, now against the current title, works.
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('option', { name: 'Laptop name' })).toBeTruthy();
  });
});

const evidence = { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'owner' }, basis: [], label: 'owner-stated' };
const memEvidence = { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'stated by the owner in EVIE' }, conversationId: null, messageId: null, basis: [] };
const memVersion = (content: string, version = 1) => ({ version, content, evidence: memEvidence, eventTime: null, recordedAt: '2026-12-01T10:00:00.000Z', change: version === 1 ? 'created' : 'corrected', reason: null, erased: false });
const memory = (content: string, version = 1) => ({
  id: 'm1', category: 'fact', status: 'active', content, subject: null, attribute: null, excludedFromRetrieval: false, sharing: 'private', version,
  current: memVersion(content, version), conflicts: [], createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', erasedAt: null,
});

describe('F7 memory and life: newer server data is never overwritten by a stale device', () => {
  it('refreshes the memory list when the device comes back online', async () => {
    let current = memory('Lives in synthetic Pune');
    mockFetch({ 'GET /memories': () => json({ memories: [current] }) });
    render(<MemoryPage />);
    expect(await screen.findByText('Lives in synthetic Pune')).toBeTruthy();
    current = memory('Lives in synthetic Nagpur', 2);
    await act(async () => void window.dispatchEvent(new Event('online')));
    expect(await screen.findByText('Lives in synthetic Nagpur')).toBeTruthy();
  });

  it('a correction based on an older version is refused, the newer copy is shown and the owner’s text is kept', async () => {
    let current = memory('Lives in synthetic Pune');
    const { calls } = mockFetch({
      'GET /memories': () => json({ memories: [current] }),
      'GET /memories/m1': () => json({ memory: { ...current, versions: [] } }),
      'POST /memories/m1/corrections': (call) =>
        (call.body as { expectedVersion: number }).expectedVersion === current.version
          ? json({ memory: { ...memory((call.body as { content: string }).content, current.version + 1), versions: [] } })
          : apiError(409, 'stale_version', 'This memory was changed on another device since you opened it. Your correction was not saved. Review the current version and try again.'),
    });
    render(<MemoryPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Correct: Lives in synthetic Pune' }));
    current = memory('Lives in synthetic Mumbai', 2); // corrected on the phone meanwhile
    const form = screen.getByRole('form', { name: 'Correct this memory' });
    fireEvent.change(within(form).getByLabelText('Corrected memory'), { target: { value: 'Lives in synthetic Nagpur' } });
    fireEvent.click(within(form).getByRole('button', { name: /Save/ }));
    expect(await screen.findByText(/changed on another device/)).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /memories/m1/corrections')?.body).toMatchObject({ content: 'Lives in synthetic Nagpur', expectedVersion: 1 });
    expect(await screen.findByText('Lives in synthetic Mumbai')).toBeTruthy();
    expect((within(screen.getByRole('form', { name: 'Correct this memory' })).getByLabelText('Corrected memory') as HTMLTextAreaElement).value).toBe('Lives in synthetic Nagpur');
    // Having seen the newer copy, saving again is a deliberate correction of it (version 2), and succeeds.
    fireEvent.click(within(screen.getByRole('form', { name: 'Correct this memory' })).getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(calls.filter((c) => c.key === 'POST /memories/m1/corrections').map((c) => (c.body as { expectedVersion: number }).expectedVersion)).toEqual([1, 2]));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Correct this memory' })).toBeNull());
  });
});

const lifeVersion = (title: string) => ({ version: 1, title, details: {}, note: null, evidence, effectiveTime: null, recordedAt: '2026-12-01T10:00:00.000Z', change: 'created', erased: false });
const entity = (id: string, title: string) => ({ id, type: 'event', status: 'active', title, excludedFromRetrieval: false, sharing: 'private', version: 1, current: lifeVersion(title), createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', erasedAt: null });
const detail = (e: ReturnType<typeof entity>) => ({ ...e, versions: [e.current], states: [{ ...e.current, correctedBy: [], current: true }], links: [], relatedDecisions: [], asOf: null });
const timeline = { items: [], undated: [], unplacedMemories: 0 };

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="location">{location.pathname + location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>browser back</button>
    </>
  );
}

describe('F7 Life page: the back button closes an open record', () => {
  const routes = (e: ReturnType<typeof entity>) => ({
    'GET /life/timeline': () => json(timeline),
    'GET /life/entities': () => json({ entities: [e] }),
    'GET /life/entities/e1': () => json({ entity: detail(e) }),
  });
  const page = (initial: string) =>
    render(
      <MemoryRouter initialEntries={['/memory', initial]} initialIndex={1}>
        <Routes>
          <Route path="/life" element={<><LifePage /><Where /></>} />
          <Route path="/memory" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );

  it('puts the open record in the URL, and back closes it instead of leaving the page', async () => {
    const e = entity('e1', 'Synthetic graduation');
    mockFetch(routes(e));
    page('/life');
    fireEvent.click(await screen.findByRole('button', { name: 'People, places and projects' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic graduation' }));
    expect(await screen.findByRole('region', { name: 'Record details' })).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe('/life?record=e1');
    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Record details' })).toBeNull());
    expect(screen.getByLabelText('location').textContent).toBe('/life');
  });

  it('opens a record from a link (another device, a reload), and Close stays on the Life page', async () => {
    mockFetch(routes(entity('e1', 'Synthetic graduation')));
    page('/life?record=e1');
    expect(await screen.findByRole('region', { name: 'Record details' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Record details' })).toBeNull());
    expect(screen.getByLabelText('location').textContent).toBe('/life');
  });
});

const user = { id: 'u1', email: 'owner@example.test', displayName: 'Owner', createdAt: '2026-11-15T00:00:00.000Z' };
describe('F7 sessions: an ended or revoked session is explained, never silent', () => {
  it('tells the owner the session on this device ended (expired, revoked elsewhere) and asks for sign-in', async () => {
    mockFetch({ 'GET /auth/me': () => json({ user }) });
    render(<AuthProvider><AuthGate><p>Private app</p></AuthGate></AuthProvider>);
    expect(await screen.findByText('Private app')).toBeTruthy();
    act(() => notifyUnauthorized()); // what api.ts does once the server confirms the session is gone
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText(/Your session on this device has ended/)).toBeTruthy();
    expect(screen.queryByText('Private app')).toBeNull();
  });

  it('shows no such notice to a device that simply was not signed in', async () => {
    mockFetch({ 'GET /auth/me': () => apiError(401, 'unauthorized', 'Authentication is required.') });
    render(<AuthProvider><AuthGate><p>Private app</p></AuthGate></AuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText(/session on this device has ended/)).toBeNull();
  });
});
