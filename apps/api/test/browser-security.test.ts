import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { API_CSP, COMMON_SECURITY_HEADERS, HTML_CSP, PERMISSIONS_POLICY } from '../src/http/security-headers';
import { nodeStaticAssets } from '../src/static/node-assets';
import { CSRF_HEADERS, createTestApp, registerOwner, sessionCookieHeader } from './helpers';

// F2.2 headers (V18) and the one-origin static server. The real browser behaviour of these headers is exercised by
// the Playwright suite (apps/web/e2e); this file asserts the exact values on every kind of response.

const dist = mkdtempSync(join(tmpdir(), 'pappu-dist-'));
mkdirSync(join(dist, 'assets'));
writeFileSync(join(dist, 'index.html'), '<!doctype html><title>PAPPU</title><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script>');
writeFileSync(join(dist, 'assets', 'index-abc123.js'), 'console.log("app");');
writeFileSync(join(dist, 'manifest.webmanifest'), '{"name":"PAPPU"}');
writeFileSync(join(dist, '.env'), 'SECRET=never-served');
afterAll(() => rmSync(dist, { recursive: true, force: true }));

function withAssets() {
  return createTestApp({ overrides: { staticAssets: nodeStaticAssets(dist) } });
}

function expectCommonHeaders(res: Response, label: string) {
  for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) expect(res.headers.get(name), `${label}: ${name}`).toBe(value);
  expect(res.headers.get('access-control-allow-origin'), label).toBeNull();
  expect(res.headers.get('server'), label).toBeNull();
  expect(res.headers.get('x-powered-by'), label).toBeNull();
}
const expectApiHeaders = (res: Response, label: string) => {
  expectCommonHeaders(res, label);
  expect(res.headers.get('content-security-policy'), label).toBe(API_CSP);
  expect(res.headers.get('cache-control'), label).toBe('no-store');
};
const expectHtmlHeaders = (res: Response, label: string) => {
  expectCommonHeaders(res, label);
  expect(res.headers.get('content-security-policy'), label).toBe(HTML_CSP);
};

describe('the approved policies, exactly', () => {
  it('uses the v2.1/v2.2 production CSP with no unsafe-inline or unsafe-eval', () => {
    expect(HTML_CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'",
    );
    expect(API_CSP).toBe("default-src 'none'; frame-ancestors 'none'");
    for (const csp of [HTML_CSP, API_CSP]) {
      expect(csp).not.toMatch(/unsafe-|data:|blob:|https?:|\*/);
    }
  });

  it('disables the microphone and every other powerful feature', () => {
    expect(PERMISSIONS_POLICY).toBe('microphone=(), camera=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=(), payment=(), interest-cohort=()');
    expect(COMMON_SECURITY_HEADERS).toMatchObject({
      'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
  });
});

describe('API responses carry the API header set', () => {
  it('on success, client errors, CSRF refusals, 404, 413 and 500', async () => {
    const { app } = createTestApp();
    const token = await registerOwner(app);
    const cases: [string, Promise<Response>][] = [
      ['200 public health', Promise.resolve(app.request('/api/v1/health'))],
      ['200 signed in', Promise.resolve(app.request('/api/v1/auth/me', { headers: sessionCookieHeader(token) }))],
      ['401', Promise.resolve(app.request('/api/v1/auth/me'))],
      ['403 csrf', Promise.resolve(app.request('/api/v1/auth/logout', { method: 'POST' }))],
      ['404', Promise.resolve(app.request('/api/v1/nope'))],
      ['413', Promise.resolve(app.request('/api/v1/auth/login', { method: 'POST', headers: { ...CSRF_HEADERS, 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024) }, body: 'x'.repeat(2 * 1024 * 1024) }))],
    ];
    for (const [label, pending] of cases) expectApiHeaders(await pending, label);

    const failing = createTestApp({ overrides: { db: { driver: 'sqlite', all: () => Promise.reject(new Error('x')), first: () => Promise.reject(new Error('x')), run: () => Promise.reject(new Error('x')), batch: () => Promise.reject(new Error('x')), ping: () => Promise.resolve() } } });
    const res500 = await failing.app.request('/api/v1/auth/login', { method: 'POST', headers: { ...CSRF_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.test', password: 'whatever' }) });
    expect(res500.status).toBe(500);
    expectApiHeaders(res500, '500');
  });
});

describe('one origin: the PWA is served by the same app with the HTML header set', () => {
  it('serves index.html, client-side routes, hashed assets and the manifest', async () => {
    const { app } = withAssets();
    for (const path of ['/', '/settings', '/memory', '/tasks', '/does-not-exist']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe('text/html; charset=utf-8');
      expect(res.headers.get('cache-control'), path).toBe('no-cache');
      expect(await res.text(), path).toContain('<div id="root">');
      expectHtmlHeaders(res, path);
    }
    const js = await app.request('/assets/index-abc123.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expectHtmlHeaders(js, 'asset');
    const manifest = await app.request('/manifest.webmanifest');
    expect(manifest.headers.get('content-type')).toBe('application/manifest+json');
    expectHtmlHeaders(manifest, 'manifest');
    const head = await app.request('/', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('never serves files outside the build, dotfiles, or unknown types, and 404s carry the headers', async () => {
    const { app } = withAssets();
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/../../package.json', '/.env', '/assets/missing.js', '/x.php', '/%00.js']) {
      const res = await app.request(path);
      expect([400, 404], path).toContain(res.status);
      expect(await res.clone().text(), path).not.toContain('id="root"'); // not the SPA fallback either
      expect(await res.text(), path).not.toContain('never-served');
      expectHtmlHeaders(res, path);
    }
  });

  it('keeps /api on the API: unknown API paths are JSON 404s, never the SPA', async () => {
    const { app } = withAssets();
    const res = await app.request('/api/v1/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expectApiHeaders(res, 'api 404');
  });

  it('does not answer state-changing methods on PWA paths', async () => {
    const { app } = withAssets();
    const res = await app.request('/', { method: 'POST' });
    expect(res.status).toBe(404);
    expectHtmlHeaders(res, 'POST /');
  });
});

describe('the Cloudflare Worker entry (local, with a stand-in assets binding)', () => {
  it('routes the PWA through the assets binding and adds the HTML headers even to immutable responses', async () => {
    const worker = (await import('../src/worker')).default;
    const seen: string[] = [];
    const env = {
      NODE_ENV: 'production',
      SESSION_SECRET: 'worker-test-secret-'.padEnd(48, 'w'),
      THROTTLE_KEYS: `t1:${'worker-throttle-'.padEnd(48, 't')}`,
      DEVICE_KEYS: `d1:${'worker-device-'.padEnd(48, 'd')}`,
      AUDIT_KEYS: `a1:${'worker-audit-'.padEnd(48, 'a')}`,
      APP_ORIGIN: 'https://pappu.example.test',
      DB: {} as never, // not touched by these requests
      ASSETS: {
        fetch: async (request: Request) => {
          seen.push(new URL(request.url).pathname);
          // A Response whose headers are immutable, like one returned by a platform fetch: any edit throws.
          const immutable = new Response('<!doctype html><div id="root"></div>', { headers: { 'content-type': 'text/html' } });
          const locked = new Headers(immutable.headers);
          for (const m of ['set', 'append', 'delete'] as const) {
            Object.defineProperty(locked, m, { value: () => { throw new TypeError('immutable headers'); } });
          }
          Object.defineProperty(immutable, 'headers', { value: locked });
          return immutable;
        },
      },
    };
    const page = await worker.fetch(new Request('https://pappu.example.test/settings'), env);
    expect(page.status).toBe(200);
    expectHtmlHeaders(page, 'worker page');
    expect(seen).toEqual(['/settings']);
    const health = await worker.fetch(new Request('https://pappu.example.test/api/v1/health'), env);
    expect(await health.json()).toEqual({ status: 'ok' });
    expectApiHeaders(health, 'worker api');
    expect(seen).toEqual(['/settings']); // /api never reaches the assets binding
  });

  it('wrangler.toml declares the one-origin assets binding and no CORS', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/\[assets\][^[]*directory = "\.\.\/web\/dist"/);
    expect(toml).toMatch(/\[assets\][^[]*binding = "ASSETS"/);
    expect(toml).toMatch(/\[assets\][^[]*run_worker_first = true/);
    expect(toml).toMatch(/\[assets\][^[]*not_found_handling = "single-page-application"/);
    expect(toml).toMatch(/APP_ORIGIN = "https:\/\//);
    expect(toml).not.toMatch(/^\s*CORS_ORIGINS\s*=/m);
  });
});
