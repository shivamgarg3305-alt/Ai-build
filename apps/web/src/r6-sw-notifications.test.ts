// R6: the service worker's part in browser notifications. It only handles a tap on a notification the PAGE showed:
// it focuses EVIE, or opens its notification settings. It has no push listener (nothing arrives when EVIE is closed).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Through a variable (as in security-lint.test.ts): Vite rewrites a literal `new URL('./x', import.meta.url)`.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const source = readFileSync(here('../pwa/sw.js'), 'utf8');

function worker(windows: { url: string; focus: () => Promise<unknown> }[]) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const clients = { claim: vi.fn(), matchAll: vi.fn(async () => windows), openWindow: vi.fn(async () => null) };
  runInNewContext(source.replaceAll('__EVIE_BUILD__', 'test'), {
    self: { location: { origin: 'https://evie.example.test' }, addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn), clients, skipWaiting: vi.fn() },
    caches: {},
    fetch: vi.fn(),
    URL,
    Response,
    Promise,
  });
  const tap = async () => {
    let pending: Promise<unknown> | undefined;
    const close = vi.fn();
    listeners['notificationclick']!({ notification: { close }, waitUntil: (p: Promise<unknown>) => void (pending = p) });
    await pending;
    return close;
  };
  return { listeners, clients, tap };
}

describe('R6: service worker and browser notifications', () => {
  it('a tap closes the notification and focuses an open EVIE window', async () => {
    const focus = vi.fn(async () => undefined);
    const w = worker([{ url: 'https://elsewhere.example.test/', focus: vi.fn() }, { url: 'https://evie.example.test/today', focus }]);
    const close = await w.tap();
    expect(close).toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(w.clients.openWindow).not.toHaveBeenCalled();
  });

  it('with no EVIE window open, a tap opens the notification settings', async () => {
    const w = worker([]);
    await w.tap();
    expect(w.clients.openWindow).toHaveBeenCalledWith('/settings');
  });

  it('has no push listener: nothing can arrive while EVIE is closed', () => {
    const w = worker([]);
    expect(Object.keys(w.listeners).sort()).toEqual(['activate', 'fetch', 'install', 'message', 'notificationclick']);
    expect(source).not.toMatch(/addEventListener\(\s*['"]push/);
  });
});
