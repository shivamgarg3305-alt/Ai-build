import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- a plain .mjs build script without type declarations
import { checkCss, checkHtml, checkJs } from '../scripts/check-dist.mjs';
import { applyUpdate, onUpdateReady, registerServiceWorker, resetPwaForTests, workerScriptUrl } from './lib/pwa';

// F7: installability, the service worker's caching rules and the update flow. jsdom has no service worker, so the
// worker script itself runs in a Node vm with a minimal, faithful fake of the Cache Storage and fetch APIs. Whether a
// real browser installs it is covered by e2e/sync-devices.spec.ts (Chromium only).
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const root = join(dirname(here('./styles.css')), '..');
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');
const manifest = JSON.parse(read('public/manifest.webmanifest')) as {
  id: string; name: string; short_name: string; start_url: string; scope: string; display: string; background_color: string; theme_color: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
};
const html = read('index.html');

/** Width and height from a PNG's IHDR chunk. */
function pngSize(relative: string): { width: number; height: number } {
  const bytes = readFileSync(join(root, 'public', relative));
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(bytes.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('F7 manifest and installation', () => {
  it('is a valid standalone web app manifest named EVIE, scoped to the whole origin', () => {
    expect(manifest).toMatchObject({ id: '/', name: 'EVIE', short_name: 'EVIE', start_url: '/', scope: '/', display: 'standalone', background_color: '#FFFFFF', theme_color: '#FFFFFF' });
    expect(manifest.short_name.length).toBeLessThanOrEqual(12); // fits under a home-screen icon
  });

  it('lists only icons that exist, with their real sizes: PNG 192 and 512 for install, a maskable 512, and the SVG', () => {
    for (const icon of manifest.icons) {
      expect(existsSync(join(root, 'public', icon.src)), icon.src).toBe(true);
      expect(icon.src.startsWith('/')).toBe(true);
      if (icon.type === 'image/png') {
        const [w, h] = icon.sizes.split('x').map(Number);
        expect(pngSize(icon.src)).toEqual({ width: w, height: h });
      }
    }
    const png = (purpose: string, size: string) => manifest.icons.some((i) => i.type === 'image/png' && i.purpose === purpose && i.sizes === size);
    expect(png('any', '192x192')).toBe(true);
    expect(png('any', '512x512')).toBe(true);
    expect(png('maskable', '512x512')).toBe(true);
  });

  it('gives iPhone Safari a 180px home-screen icon, an EVIE title and a resizing keyboard viewport', () => {
    expect(html).toMatch(/<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon.png" \/>/);
    expect(pngSize('/icons/apple-touch-icon.png')).toEqual({ width: 180, height: 180 });
    expect(html).toMatch(/name="apple-mobile-web-app-title" content="EVIE"/);
    expect(html).toMatch(/<title>EVIE<\/title>/);
    expect(html).toMatch(/interactive-widget=resizes-content/);
  });

  it('keeps the logo itself unchanged (the PNG icons are rasterised from it, never redrawn)', () => {
    const sha = createHash('sha256').update(readFileSync(join(root, 'public/icon.svg'))).digest('hex');
    expect(sha).toBe('37ce1c5fff62d86a39f7e73a81a94001a31bee2d4ab306c7b0f5312bb41fa1ed');
  });

  it('ships an offline page and stylesheet that pass the production asset check and are black and white only', () => {
    expect(checkHtml('offline.html', read('public/offline.html'))).toEqual([]);
    const css = read('public/offline.css');
    expect(checkCss('offline.css', css)).toEqual([]);
    for (const text of [css, read('public/offline.html')]) {
      expect([...text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toUpperCase()).filter((h) => h !== '#FFFFFF' && h !== '#000000')).toEqual([]);
      expect(text).not.toMatch(/gradient\(|rgba?\(|hsla?\(|opacity|shadow/i);
    }
    // Honest: it never claims the app works offline.
    expect(read('public/offline.html')).toMatch(/not available while you are offline/);
  });
});

// ---- the service worker, run in a vm ------------------------------------------------------------------------------
const ORIGIN = 'https://evie.test';
type Listener = (event: unknown) => void;

function loadWorker(network: (url: string) => Promise<Response>) {
  const store = new Map<string, Map<string, Response>>();
  const key = (r: unknown) => new URL(typeof r === 'string' ? r : (r as { url: string }).url, ORIGIN).href;
  const cacheOf = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const entries = store.get(name)!;
    return {
      match: async (r: unknown) => entries.get(key(r))?.clone(),
      put: async (r: unknown, res: Response) => void entries.set(key(r), res),
      addAll: async (urls: string[]) => {
        for (const u of urls) entries.set(key(u), await network(key(u)));
      },
    };
  };
  const caches = {
    open: async (name: string) => cacheOf(name),
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };
  const listeners: Record<string, Listener> = {};
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: Listener) => void (listeners[type] = fn),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined) },
  };
  const fetch = vi.fn((request: { url: string } | string) => network(key(request)));
  runInNewContext(read('pwa/sw.js').replaceAll('__EVIE_BUILD__', 'test'), { self, caches, fetch, URL, Response, Promise });

  const wait = async (type: string, event: Record<string, unknown>) => {
    let pending: Promise<unknown> | undefined;
    let responded: Promise<Response> | undefined;
    listeners[type]!({ ...event, waitUntil: (p: Promise<unknown>) => void (pending = p), respondWith: (p: Promise<Response>) => void (responded = p) });
    await pending;
    return responded;
  };
  const request = (path: string, init: { method?: string; mode?: string } = {}) =>
    wait('fetch', { request: { url: new URL(path, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors' } });
  return { store, self, fetch, wait, request };
}

const ok = (body: string, headers: Record<string, string> = {}) => Promise.resolve(Object.defineProperty(new Response(body, { headers }), 'type', { value: 'basic' }));
const down = () => Promise.reject(new TypeError('Failed to fetch'));

describe('F7 service worker: what is cached, and what never is', () => {
  it('precaches only the offline page, its stylesheet and the icons: no app page, no API response', async () => {
    const sw = loadWorker((url) => ok(`body of ${url}`));
    await sw.wait('install', {});
    expect([...sw.store.keys()]).toEqual(['evie-test']);
    expect([...sw.store.get('evie-test')!.keys()].map((u) => new URL(u).pathname).sort()).toEqual(['/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/offline.css', '/offline.html']);
    expect(sw.self.skipWaiting).not.toHaveBeenCalled(); // a new worker waits for the owner
  });

  it('never intercepts the API, whatever the method, nor another origin or a non-GET request', async () => {
    const sw = loadWorker((url) => ok(url));
    for (const path of ['/api/v1/memories', '/api/v1/assistant/conversations/c1/messages?after=0', '/api/v1/auth/me', '/api']) {
      expect(await sw.request(path), path).toBeUndefined();
      expect(await sw.request(path, { mode: 'navigate' }), `${path} (navigation)`).toBeUndefined();
    }
    expect(await sw.request('/assets/app.js', { method: 'POST' })).toBeUndefined();
    expect(await sw.request('https://elsewhere.test/assets/x.js')).toBeUndefined();
    expect(sw.fetch).not.toHaveBeenCalled();
    expect(sw.store.size).toBe(0);
  });

  it('serves pages from the network, and the offline page only when the network fails; pages are never stored', async () => {
    let online = true;
    const sw = loadWorker((url) => (online ? ok(`page ${new URL(url).pathname}`) : down()));
    await sw.wait('install', {});
    const live = await sw.request('/memory', { mode: 'navigate' });
    expect(await live!.text()).toBe('page /memory');
    online = false;
    const fallback = await sw.request('/life?record=x', { mode: 'navigate' });
    expect(await fallback!.text()).toBe('page /offline.html');
    expect([...sw.store.get('evie-test')!.keys()].some((u) => /\/(memory|life)/.test(u))).toBe(false);
  });

  it('caches hashed assets after the first load and serves them from the cache; never a no-store response', async () => {
    let calls = 0;
    const sw = loadWorker((url) => {
      calls++;
      return url.includes('private') ? ok('x', { 'cache-control': 'no-store' }) : ok(`asset ${new URL(url).pathname}`);
    });
    expect(await (await sw.request('/assets/index-abc123.js'))!.text()).toBe('asset /assets/index-abc123.js');
    expect(await (await sw.request('/assets/index-abc123.js'))!.text()).toBe('asset /assets/index-abc123.js');
    expect(calls).toBe(1);
    await sw.request('/assets/private.js');
    expect([...sw.store.get('evie-test')!.keys()].some((u) => u.includes('private'))).toBe(false);
  });

  it('on activation deletes only older EVIE caches, then takes control', async () => {
    const sw = loadWorker((url) => ok(url));
    sw.store.set('evie-old', new Map());
    sw.store.set('evie-test', new Map());
    sw.store.set('unrelated', new Map());
    await sw.wait('activate', {});
    expect([...sw.store.keys()].sort()).toEqual(['evie-test', 'unrelated']);
    expect(sw.self.clients.claim).toHaveBeenCalled();
  });

  it('takes over only when the page asks (the owner tapped "Reload to update")', async () => {
    const sw = loadWorker((url) => ok(url));
    await sw.wait('message', { data: { type: 'something else' } });
    expect(sw.self.skipWaiting).not.toHaveBeenCalled();
    await sw.wait('message', { data: { type: 'SKIP_WAITING' } });
    expect(sw.self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('passes the production asset check, and stores nothing in IndexedDB or web storage', () => {
    const source = read('pwa/sw.js');
    expect(checkJs('sw.js', source)).toEqual([]);
    expect(source).not.toMatch(/indexedDB|localStorage|sessionStorage|importScripts/);
  });
});

// ---- registration and updates ------------------------------------------------------------------------------------
class FakeWorker extends EventTarget {
  state = 'installing';
  postMessage = vi.fn();
  become(state: string) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}
function fakeContainer(controller: object | null) {
  const registration = Object.assign(new EventTarget(), { waiting: null as FakeWorker | null, installing: null as FakeWorker | null, update: vi.fn(async () => undefined) });
  const container = Object.assign(new EventTarget(), { controller, register: vi.fn(async () => registration) });
  return { container, registration };
}

describe('F7 registration: Trusted Types and user-approved updates', () => {
  beforeEach(resetPwaForTests);
  afterEach(resetPwaForTests);

  it('passes the worker URL through a Trusted Types policy that accepts /sw.js and nothing else', () => {
    const createPolicy = vi.fn((_name: string, rules: { createScriptURL(input: string): string }) => ({ createScriptURL: (u: string) => ({ trusted: rules.createScriptURL(u) }) }));
    expect(workerScriptUrl('/sw.js', { trustedTypes: { createPolicy } })).toEqual({ trusted: '/sw.js' });
    expect(workerScriptUrl('/sw.js', { trustedTypes: { createPolicy } })).toEqual({ trusted: '/sw.js' });
    expect(createPolicy).toHaveBeenCalledTimes(1);
    expect(() => workerScriptUrl('/evil.js', { trustedTypes: { createPolicy } })).toThrow(TypeError);
    expect(() => workerScriptUrl('https://elsewhere.test/sw.js', {})).toThrow(TypeError);
    expect(workerScriptUrl('/sw.js', {})).toBe('/sw.js');
  });

  it('registers /sw.js for the whole origin, bypassing the HTTP cache for update checks', async () => {
    const { container } = fakeContainer(null);
    await registerServiceWorker(container as never);
    expect(container.register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' });
  });

  it('offers an update only when a new worker is waiting behind a current one, and reloads only after the owner agrees', async () => {
    const { container, registration } = fakeContainer({});
    const reload = vi.fn();
    const ready: boolean[] = [];
    onUpdateReady((r) => ready.push(r));
    await registerServiceWorker(container as never, reload);
    const next = new FakeWorker();
    registration.installing = next;
    registration.dispatchEvent(new Event('updatefound'));
    next.become('installed');
    expect(ready.at(-1)).toBe(true);
    container.dispatchEvent(new Event('controllerchange')); // not asked for: no reload
    expect(reload).not.toHaveBeenCalled();
    applyUpdate();
    expect(next.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    container.dispatchEvent(new Event('controllerchange'));
    container.dispatchEvent(new Event('controllerchange'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not offer an "update" on the first install, and does nothing without service worker support', async () => {
    const { container, registration } = fakeContainer(null);
    const ready: boolean[] = [];
    onUpdateReady((r) => ready.push(r));
    const first = new FakeWorker();
    registration.installing = first;
    await registerServiceWorker(container as never);
    first.become('installed');
    expect(ready).toEqual([false]);
    await expect(registerServiceWorker(undefined)).resolves.toBeUndefined();
  });
});

describe('F7 mobile CSS contract (jsdom cannot lay out; e2e/mobile.spec.ts checks emulated phones)', () => {
  const css = read('src/styles.css');
  it('moves the floating bottom bar out of the way while the keyboard is up for the message box, phones only', () => {
    expect(css).toMatch(/\.shell:has\(\.composer textarea:focus\) \.nav \{ display: none; \}/);
    const desktop = css.slice(css.lastIndexOf('@media (min-width: 900px)'));
    expect(desktop).toMatch(/\.shell:has\(\.composer textarea:focus\) \.nav \{ display: flex; \}/);
  });
  it('keeps new inputs at 16px and every new tap target at 44px or more', () => {
    expect(css).toMatch(/\.rename-form input \{[^}]*font-size: 1rem/);
    expect(css).toMatch(/\.rename-form input \{[^}]*min-height: 2\.75rem/);
    expect(css).toMatch(/\.msg-details summary \{[^}]*min-height: 2\.75rem/);
  });
});
