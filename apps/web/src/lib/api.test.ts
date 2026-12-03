import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, fetchAiStatus, login, reauthenticate, sendMessage } from './api';
import { onUnauthorized } from './session';
import { apiError, deferred, json, mockFetch, reply, status } from '../test/helpers';

describe('api client', () => {
  afterEach(() => vi.useRealTimers());

  it('sends only the new message (F2.4: no history, no owner), same-origin with the CSRF header and no token, and validates the reply', async () => {
    const { calls } = mockFetch({ 'POST /assistant/respond': () => json(reply('Hello, Sir.')) });
    const result = await sendMessage('hi', null, 'req-0000000000000001');
    expect(result.message.content).toBe('Hello, Sir.');
    // F2.2: the browser attaches the HttpOnly cookie itself; the app never sends a credential.
    expect(calls[0]!.headers.get('authorization')).toBeNull();
    expect(calls[0]!.headers.get('x-pappu-request')).toBe('1');
    expect(calls[0]!.credentials).toBe('same-origin');
    expect(calls[0]!.url).toBe('/api/v1/assistant/respond'); // relative: always this page's own origin
    expect(calls[0]!.body).toEqual({ message: 'hi', clientRequestId: 'req-0000000000000001' });
  });

  it('rejects a reply that does not match the shared schema', async () => {
    mockFetch({ 'POST /assistant/respond': () => json({ message: { role: 'assistant' } }) });
    await expect(sendMessage('hi', null, 'req-0000000000000002')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('turns a server error into an ApiError with its code, details and retry hints', async () => {
    mockFetch({ 'POST /assistant/respond': () => apiError(429, 'ai_rate_limited', 'Slow down.', { retryable: true, retryAfterSeconds: 30 }) });
    const error = await sendMessage('hi', null, 'req-0000000000000003').catch((e: unknown) => e as ApiError);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'ai_rate_limited', status: 429, retryable: true, retryAfterSeconds: 30 });
  });

  it('treats a non-JSON error body as a generic bad response', async () => {
    mockFetch({ 'GET /assistant/ai/status': () => new Response('<html>502</html>', { status: 502 }) });
    await expect(fetchAiStatus()).rejects.toMatchObject({ code: 'bad_response', status: 502 });
  });

  it('reports a network failure as retryable', async () => {
    mockFetch({ 'GET /assistant/ai/status': () => { throw new TypeError('Failed to fetch'); } });
    await expect(fetchAiStatus()).rejects.toMatchObject({ code: 'network_error', retryable: true });
  });

  it('times out a request that never answers', async () => {
    vi.useFakeTimers();
    mockFetch({ 'GET /assistant/ai/status': (call) => new Promise<Response>((_res, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')))) });
    const pending = fetchAiStatus().catch((e: unknown) => e as ApiError);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await pending).toMatchObject({ code: 'timeout', retryable: true });
  });

  it('signs the user out when the server CONFIRMS the session is gone', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    const { count } = mockFetch({
      'GET /assistant/ai/status': () => apiError(401, 'invalid_session', 'Your session is invalid or has expired.'),
      'GET /auth/me': () => apiError(401, 'invalid_session', 'Your session is invalid or has expired.'),
    });
    await expect(fetchAiStatus()).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(count('GET /auth/me')).toBe(1); // confirmed once, not retried
    expect(count('GET /assistant/ai/status')).toBe(1);
    off();
  });

  it('R2: a stale 401 (the cookie was rotated meanwhile) does not sign out; the request is retried once and succeeds', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    let first = true;
    const { count } = mockFetch({
      'GET /assistant/ai/status': () => (first ? ((first = false), apiError(401, 'invalid_session', 'Your session is invalid or has expired.')) : json(status())),
      'GET /auth/me': () => json({ user: { id: 'u1', email: 'o@example.test', displayName: 'O', createdAt: '2026-11-15T00:00:00.000Z' } }),
    });
    expect((await fetchAiStatus()).state).toBe('ready');
    expect(listener).not.toHaveBeenCalled();
    expect(count('GET /assistant/ai/status')).toBe(2);
    off();
  });

  it('R2: a 401 that arrives while a re-authentication is in flight waits for it before checking the session', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    const reauth = deferred<Response>();
    let rotated = false;
    const order: string[] = [];
    mockFetch({
      'POST /auth/reauth': () => reauth.promise,
      'GET /assistant/ai/status': () => (order.push(rotated ? 'status:new-cookie' : 'status:old-cookie'), rotated ? json(status()) : apiError(401, 'invalid_session', 'Your session is invalid or has expired.')),
      'GET /auth/me': () => (order.push(rotated ? 'me:new-cookie' : 'me:old-cookie'), rotated ? json({ user: { id: 'u1', email: 'o@example.test', displayName: 'O', createdAt: '2026-11-15T00:00:00.000Z' } }) : apiError(401, 'invalid_session', 'x')),
    });
    const pendingReauth = reauthenticate('correct horse battery staple');
    const pendingStatus = fetchAiStatus();
    await new Promise((resolve) => setTimeout(resolve, 20)); // the stale 401 has arrived; the re-authentication has not
    rotated = true;
    reauth.resolve(new Response(null, { status: 204 }));
    await pendingReauth;
    expect((await pendingStatus).state).toBe('ready');
    expect(order).toEqual(['status:old-cookie', 'me:new-cookie', 'status:new-cookie']);
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it('R2: a refused re-authentication is final (it is the rotation itself; no retry loop)', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    const { count } = mockFetch({ 'POST /auth/reauth': () => apiError(401, 'invalid_session', 'Your session is invalid or has expired.') });
    await expect(reauthenticate('x')).rejects.toMatchObject({ code: 'invalid_session' });
    expect(count('POST /auth/reauth')).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('does not sign out on a wrong password during re-authentication (the session is intact)', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    mockFetch({ 'POST /auth/reauth': () => apiError(401, 'invalid_credentials', 'The password is incorrect.') });
    await expect(reauthenticate('nope')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it('does not treat a wrong password as an expired session', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    const { calls } = mockFetch({ 'POST /auth/login': () => apiError(401, 'invalid_credentials', 'Email or password is incorrect.') });
    await expect(login('a@b.test', 'wrong')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(listener).not.toHaveBeenCalled();
    expect(calls[0]!.headers.get('authorization')).toBeNull(); // no client-side credential exists at all
    off();
  });

  it('parses the AI status with the shared schema', async () => {
    mockFetch({ 'GET /assistant/ai/status': () => json(status({ state: 'limit_reached' })) });
    expect((await fetchAiStatus()).state).toBe('limit_reached');
  });
});
