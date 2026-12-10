import { DatabaseSync } from 'node:sqlite';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, BOOTSTRAP_TOKEN, DATABASE_PATH, OTHER_ORIGIN } from '../playwright.config';

// F2.2 production-browser security tests: the production build, served with the production headers by the real Node
// server, driven in Chromium. Synthetic owner only. The tests run in order and share one signed-in browser context.

const OWNER = { email: 'owner@example.test', name: 'Owner', password: 'e2e synthetic passphrase 1' };
const COOKIE = '__Host-pappu_session';
const HTML_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const PERMISSIONS = 'microphone=(), camera=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=(), payment=(), interest-cohort=()';
const COMMON: Record<string, string> = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': PERMISSIONS,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

type Violation = { directive: string; blocked: string; sample: string; source: string };
declare global {
  interface Window { __csp: Violation[] }
}

/** Every document records every CSP violation from its first byte (the init script runs before page scripts). */
const COLLECTOR = () => {
  window.__csp = [];
  document.addEventListener(
    'securitypolicyviolation',
    (e) => window.__csp.push({ directive: e.effectiveDirective, blocked: e.blockedURI, sample: e.sample, source: `${e.sourceFile}:${e.lineNumber}` }),
    true,
  );
};

let context: BrowserContext;
let page: Page;
const consoleProblems: string[] = [];
const requests: string[] = [];

async function violations(p: Page = page): Promise<Violation[]> {
  return p.evaluate(() => window.__csp);
}
async function expectClean(label: string, p: Page = page) {
  // Violations are dispatched asynchronously: give the event loop a moment before reading them.
  await p.waitForTimeout(150);
  expect(await violations(p), `${label}: CSP violations`).toEqual([]);
  expect(consoleProblems, `${label}: CSP / Trusted Types console errors`).toEqual([]);
}
const sessionCookies = async (ctx: BrowserContext = context) => (await ctx.cookies(APP_ORIGIN)).filter((c) => c.name === COOKIE);

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  // F7: this suite intercepts page requests (page.route), which Playwright cannot do for requests a service worker
  // makes, so the worker is blocked HERE. The installed worker, under the same CSP collector, is tested in
  // e2e/sync-devices.spec.ts.
  context = await browser.newContext({ baseURL: APP_ORIGIN, serviceWorkers: 'block' });
  await context.addInitScript(COLLECTOR);
  page = await context.newPage();
  page.on('console', (msg) => {
    if (/Content Security Policy|Trusted Type|Refused to (load|execute|apply|connect|frame)/i.test(msg.text())) consoleProblems.push(msg.text());
  });
  page.on('request', (req) => requests.push(req.url()));
});
test.afterAll(async () => context.close());

test('the sign-in page loads with the production headers and no CSP violation', async () => {
  const res = await page.goto('/');
  expect(res!.status()).toBe(200);
  const h = res!.headers();
  expect(h['content-security-policy']).toBe(HTML_CSP);
  for (const [name, value] of Object.entries(COMMON)) expect(h[name], name).toBe(value);
  await expect(page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  await expectClean('sign-in page');
});

test('control: the collector really catches violations from page code (eval, zod\'s probe, sinks, images)', async () => {
  // Code sent through page.evaluate comes from DevTools, which Chromium exempts from CSP's eval check. A genuine control
  // must run as a PAGE script: serve a probe from this origin and add its <script src> to the real HTML response,
  // keeping the server's real headers (CSP included).
  const control = await context.newPage();
  await control.route(`${APP_ORIGIN}/e2e-probe.js`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `
        const out = [];
        try { eval('1'); out.push('eval ran'); } catch (e) { out.push('eval blocked: ' + e.name); }
        // zod's own feature probe, exactly: the throw is caught, but the browser still REPORTS a violation. This is
        // why @assistant/shared enables jitless mode (zod then never makes this call).
        try { const F = Function; new F(''); out.push('zod probe ran'); } catch (e) { out.push('zod probe blocked: ' + e.name); }
        try { document.body.insertAdjacentHTML('beforeend', '<b>x</b>'); out.push('html sink ran'); } catch (e) { out.push('html sink blocked: ' + e.name); }
        const img = document.createElement('img');
        img.src = 'https://example.invalid/pixel.png';
        document.body.append(img);
        window.__probe = out;
      `,
    }),
  );
  await control.route(`${APP_ORIGIN}/control`, async (route) => {
    const real = await route.fetch({ url: `${APP_ORIGIN}/` });
    const html = (await real.text()).replace('</body>', '<script src="/e2e-probe.js" defer></script></body>');
    await route.fulfill({ response: real, body: html });
  });
  const res = await control.goto('/control');
  expect(res!.headers()['content-security-policy']).toBe(HTML_CSP);
  await control.waitForFunction(() => Array.isArray((window as unknown as { __probe?: unknown }).__probe));
  expect(await control.evaluate(() => (window as unknown as { __probe: string[] }).__probe)).toEqual([
    'eval blocked: EvalError',
    'zod probe blocked: EvalError',
    'html sink blocked: TypeError',
  ]);
  await control.waitForTimeout(300);
  // With Trusted Types enforced, Chromium reports eval and the Function constructor as Trusted Types sink violations
  // (checked first); 'unsafe-eval' is absent as well, so either check alone refuses them.
  const seen = (await violations(control)).map((v) => `${v.directive} ${v.blocked} ${v.sample.split('|')[0]}`);
  expect(seen).toEqual([
    'require-trusted-types-for trusted-types-sink eval',
    'require-trusted-types-for trusted-types-sink Function',
    'require-trusted-types-for trusted-types-sink Element insertAdjacentHTML',
    'img-src https://example.invalid/pixel.png ',
  ]);
  // Every one came from the probe; the real app on the same page reported nothing.
  expect((await violations(control)).filter((v) => v.directive !== 'img-src').every((v) => v.source.includes('/e2e-probe.js'))).toBe(true);
  await control.close();
});

test('owner registration through the UI: the session is only an HttpOnly, Secure, SameSite=Strict, host-only cookie', async () => {
  await page.getByRole('button', { name: /Create the owner account/ }).click();
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Name').fill(OWNER.name);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByLabel('Setup token').fill(BOOTSTRAP_TOKEN);
  const registered = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/register'));
  await page.getByRole('button', { name: 'Create account' }).click();
  const res = await registered;
  expect(res.status()).toBe(201);
  expect(await res.text()).not.toMatch(/token/i);
  await expect(page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();

  const cookies = await sessionCookies();
  expect(cookies).toHaveLength(1);
  const c = cookies[0]!;
  expect(c).toMatchObject({ name: COOKIE, httpOnly: true, secure: true, sameSite: 'Strict', path: '/', domain: 'localhost' });
  expect(c.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(c.expires - Date.now() / 1000).toBeGreaterThan(29 * 24 * 3600); // persistent: the 30-day absolute lifetime

  // Script on the page can find the session nowhere.
  const visible = await page.evaluate(async () => ({
    cookie: document.cookie,
    local: Object.keys(localStorage).length,
    session: Object.keys(sessionStorage).length,
    dbs: (await indexedDB.databases()).length,
    caches: 'caches' in window ? (await caches.keys()).length : 0,
  }));
  expect(visible).toEqual({ cookie: '', local: 0, session: 0, dbs: 0, caches: 0 });
  const html = await page.content();
  expect(html).not.toContain(c.value);
  await expectClean('registration');
});

test('every route loads without a CSP violation, including the loading skeletons and deep links', async () => {
  // Slow the API down so every loading state (with its React inline-style skeletons) actually renders.
  await page.route('**/api/v1/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue().catch(() => undefined); // the navigation may have cancelled this request meanwhile
  });
  for (const [path, heading] of [['/', 'Conversation'], ['/today', 'Today'], ['/memory', 'Memory'], ['/life', 'Life'], ['/library', 'Library'], ['/tasks', 'Tasks'], ['/settings', 'Settings'], ['/no-such-page', 'Page not found']] as const) {
    const res = await page.goto(path);
    expect(res!.status(), path).toBe(200);
    expect(res!.headers()['content-security-policy'], path).toBe(HTML_CSP);
    await expect(page.getByRole('heading', { name: heading, level: 1 }), path).toBeVisible();
    if (path === '/settings') {
      await expect(page.getByText('This device')).toBeVisible();
      await expect(page.getByText('Chrome on Windows')).toBeVisible();
      await expect(page.getByText('Everything is working')).toBeVisible(); // signed-in detailed health
    }
    await expectClean(path);
  }
  // In-app navigation (no reload) too.
  for (const name of ['Memory', 'Tasks', 'Settings', 'Conversation']) {
    await page.getByRole('link', { name, exact: true }).first().click();
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  }
  await expectClean('in-app navigation');
  await page.unrouteAll({ behavior: 'ignoreErrors' });

  // The loading skeletons use React inline-style props (StatePanel.tsx). Hold the device list until they have been
  // checked on screen, with their widths really applied, and with no violation reported.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/v1/auth/sessions', async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.goto('/settings');
  const skeletons = page.locator('.loading .skeleton');
  await expect(skeletons.first()).toBeVisible();
  const widths = await skeletons.evaluateAll((els) => els.map((el) => (el as HTMLElement).style.width));
  // Every loading card shows the same four widths (since F2.5 the health card, which walks the audit chain, may still be
  // loading too, so more than one group can be on screen).
  expect(widths.length % 4).toBe(0);
  expect(widths.length).toBeGreaterThan(0);
  for (let i = 0; i < widths.length; i += 4) expect(widths.slice(i, i + 4)).toEqual(['45%', '90%', '70%', '82%']);
  const ratio = await skeletons.first().evaluate((el) => el.getBoundingClientRect().width / el.parentElement!.getBoundingClientRect().width);
  expect(ratio).toBeGreaterThan(0.3);
  expect(ratio).toBeLessThan(0.6);
  await expectClean('loading skeletons');
  release();
  await expect(page.getByText('This device')).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await expectClean('after loading');
});

test('the page never contacts another origin', async () => {
  const foreign = requests.filter((url) => !url.startsWith(`${APP_ORIGIN}/`) && !url.startsWith('data:') && url !== 'about:blank');
  expect(foreign).toEqual([]);
  expect(requests.some((u) => u.startsWith(`${APP_ORIGIN}/api/`))).toBe(true);
});

test('API, asset and error responses carry their header sets', async () => {
  const script = await page.locator('script[type="module"]').getAttribute('src');
  const checks: [string, string, number][] = [
    ['/api/v1/auth/me', API_CSP, 200],
    ['/api/v1/health', API_CSP, 200],
    ['/api/v1/health/details', API_CSP, 200],
    ['/api/v1/no-such-route', API_CSP, 404],
    [script!, HTML_CSP, 200],
    ['/manifest.webmanifest', HTML_CSP, 200],
  ];
  for (const [path, csp, status] of checks) {
    const res = await page.request.get(path);
    expect(res.status(), path).toBe(status);
    const h = res.headers();
    expect(h['content-security-policy'], path).toBe(csp);
    for (const [name, value] of Object.entries(COMMON)) expect(h[name], `${path} ${name}`).toBe(value);
    if (path.startsWith('/api/')) expect(h['cache-control'], path).toBe('no-store');
    expect(h['access-control-allow-origin'], path).toBeUndefined();
  }
  expect(await (await page.request.get('/api/v1/health')).json()).toEqual({ status: 'ok' });
});

test('Permissions-Policy: microphone and camera are refused by the policy itself (with a positive control)', async () => {
  // Fake devices are attached and permission is granted, so the ONLY thing that can refuse is the policy header.
  await context.grantPermissions(['microphone', 'camera'], { origin: APP_ORIGIN });
  const probe = (p: Page) =>
    p.evaluate(async () => {
      const out: Record<string, string> = {};
      for (const [name, constraints] of [['microphone', { audio: true }], ['camera', { video: true }]] as const) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia(constraints);
          stream.getTracks().forEach((t) => t.stop());
          out[name] = 'granted';
        } catch (e) {
          out[name] = (e as Error).name;
        }
      }
      const fp = (document as unknown as { featurePolicy?: { allowsFeature(f: string): boolean } }).featurePolicy;
      for (const f of ['microphone', 'camera', 'geolocation', 'payment', 'usb']) out[`allows:${f}`] = fp ? String(fp.allowsFeature(f)) : 'n/a';
      return out;
    });

  await page.goto('/settings');
  expect(await probe(page)).toEqual({
    microphone: 'NotAllowedError',
    camera: 'NotAllowedError',
    'allows:microphone': 'false',
    'allows:camera': 'false',
    'allows:geolocation': 'false',
    'allows:payment': 'false',
    'allows:usb': 'false',
  });

  // Positive control: the same page WITHOUT the Permissions-Policy header gets the (fake) microphone.
  const control = await context.newPage();
  await control.route(`${APP_ORIGIN}/media-control`, async (route) => {
    const real = await route.fetch({ url: `${APP_ORIGIN}/` });
    const headers = { ...real.headers() };
    delete headers['permissions-policy'];
    await route.fulfill({ response: real, headers });
  });
  await control.goto('/media-control');
  const allowed = await probe(control);
  expect(allowed.microphone).toBe('granted');
  expect(allowed['allows:microphone']).toBe('true');
  await control.close();
  await context.clearPermissions();
});

test('CSRF: page script without the header is refused; another site cannot act with the cookie', async () => {
  await page.goto('/settings');
  const sameOrigin = await page.evaluate(async () => {
    const bare = await fetch('/api/v1/auth/logout', { method: 'POST' });
    const wrongMarker = await fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'X-PAPPU-Request': '0' } });
    return [bare.status, (await bare.json()).error.code, wrongMarker.status];
  });
  expect(sameOrigin).toEqual([403, 'csrf_rejected', 403]);

  // The attacker: a plain page on another origin (and site), WITHOUT PAPPU's headers (a real attacker sets no CSP that
  // would stop its own requests).
  const attacker = await context.newPage();
  await attacker.route(`${OTHER_ORIGIN}/attacker`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>attacker</title><p>hi</p>' }));
  await attacker.goto(`${OTHER_ORIGIN}/attacker`);
  const target = `${APP_ORIGIN}/api/v1/auth/logout`;
  const crossSite = await attacker.evaluate(async (url) => {
    const out: string[] = [];
    // 1) A "simple" request (no custom header): the browser sends it without the SameSite=Strict cookie and with a
    //    foreign Origin, so the server refuses it (CSRF check); the browser then also withholds even the opaque response,
    //    because of Cross-Origin-Resource-Policy: same-origin (a TypeError for the attacker).
    try { const r = await fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include' }); out.push(`no-cors:${r.type}`); } catch (e) { out.push(`no-cors:${(e as Error).name}`); }
    // 2) With the custom header: needs a CORS preflight, which PAPPU never answers, so the request is never sent.
    try { await fetch(url, { method: 'POST', credentials: 'include', headers: { 'X-PAPPU-Request': '1' } }); out.push('preflight:sent'); } catch (e) { out.push(`preflight:${(e as Error).name}`); }
    return out;
  }, target);
  expect(crossSite).toEqual(['no-cors:TypeError', 'preflight:TypeError']);
  // 3) A cross-site form POST (top-level navigation).
  await attacker.setContent(`<form method="POST" action="${target}"><button>go</button></form>`);
  await attacker.locator('button').click().catch(() => undefined);
  await attacker.waitForTimeout(300);
  await attacker.close();

  // The session survived every attempt, and the server never performed a logout.
  expect((await page.request.get('/api/v1/auth/me')).status()).toBe(200);
  expect(await sessionCookies()).toHaveLength(1);
  const db = new DatabaseSync(DATABASE_PATH);
  const logouts = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'auth.logout'").get() as { n: number };
  db.close();
  expect(logouts.n).toBe(0);
});

test('re-authentication boundary in the UI: revoking another device asks for the password after 10 minutes', async ({ browser }) => {
  // A second device signs in.
  const other = await browser.newContext({ baseURL: APP_ORIGIN });
  const otherPage = await other.newPage();
  await otherPage.goto('/');
  await otherPage.getByLabel('Email').fill(OWNER.email);
  await otherPage.getByLabel('Password').fill(OWNER.password);
  await otherPage.getByRole('button', { name: 'Sign in' }).click();
  await expect(otherPage.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();

  // Age this browser's password proof by 11 minutes, directly in the synthetic test database.
  const ownToken = (await sessionCookies())[0]!.value;
  const db = new DatabaseSync(DATABASE_PATH);
  const old = new Date(Date.now() - 11 * 60_000).toISOString();
  const changed = db.prepare("UPDATE sessions SET auth_time = ? WHERE rotated_from IS NULL AND id = (SELECT id FROM sessions ORDER BY created_at LIMIT 1)").run(old);
  db.close();
  expect(changed.changes).toBe(1);

  await page.goto('/settings');
  // The Devices panel's own list (the Trusted browsers panel below uses the same item style).
  const items = page.locator('.panel').filter({ hasText: 'Devices signed in to PAPPU' }).locator('.session-item');
  await expect(items).toHaveCount(2);
  await page.getByRole('button', { name: 'Sign out Chrome on Windows' }).click();
  const form = page.getByRole('form', { name: 'Confirm with your password' });
  await expect(form).toBeVisible();
  await form.getByLabel('Password').fill('not the password');
  await form.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'The password is incorrect.' })).toBeVisible();
  await form.getByLabel('Password').fill(OWNER.password);
  await form.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Chrome on Windows was signed out.')).toBeVisible();
  await expect(items).toHaveCount(1);

  // Re-authentication rotated this browser's cookie; the other device is signed out on its next request.
  const rotated = (await sessionCookies())[0]!.value;
  expect(rotated).not.toBe(ownToken);
  expect((await otherPage.request.get('/api/v1/auth/me')).status()).toBe(401);
  await otherPage.reload();
  await expect(otherPage.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  await other.close();
  await expectClean('re-authentication');
});

test('F2.3: a sign-in makes the browser a trusted device (HttpOnly cookie); trusted browsers and recovery codes work with no CSP violation', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: APP_ORIGIN });
  await ctx.addInitScript(COLLECTOR);
  const p = await ctx.newPage();
  await p.goto('/');
  await p.getByLabel('Email').fill(OWNER.email);
  await p.getByLabel('Password').fill(OWNER.password);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await expect(p.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();

  const device = (await ctx.cookies(APP_ORIGIN)).filter((c) => c.name === '__Host-pappu_device');
  expect(device).toHaveLength(1);
  expect(device[0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/', domain: 'localhost' });
  expect(device[0]!.value).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  expect(await p.evaluate(() => ({ cookie: document.cookie, local: localStorage.length, session: sessionStorage.length }))).toEqual({ cookie: '', local: 0, session: 0 });

  await p.goto('/settings');
  const trusted = p.locator('.panel').filter({ hasText: 'Browsers you have signed in on' });
  await expect(trusted.getByText('This browser')).toBeVisible();
  // Recovery codes: generated in the browser (this session's password proof is fresh), shown once, then hidden.
  const recovery = p.locator('.panel').filter({ hasText: /recovery codes|codes unused/i });
  await recovery.getByRole('button', { name: /Generate (recovery|new) codes/ }).first().click();
  const confirm = p.getByRole('alertdialog', { name: 'Replace your recovery codes?' });
  if (await confirm.isVisible().catch(() => false)) await confirm.getByRole('button', { name: 'Generate new codes' }).click();
  const codes = p.getByRole('region', { name: 'Your new recovery codes' });
  await expect(codes.locator('li')).toHaveCount(10);
  const first = (await codes.locator('li').first().textContent())!;
  expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
  expect(await p.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
  await codes.getByRole('button', { name: 'I have saved these codes' }).click();
  await expect(p.getByText(first)).toHaveCount(0);
  await expect(recovery.getByText(/10 of 10 codes unused/)).toBeVisible();
  await p.waitForTimeout(150);
  expect(await p.evaluate(() => window.__csp)).toEqual([]);
  await ctx.close();
});

test('F2.4: the conversation is server-owned: the stored thread survives a reload, and another account\'s data is never reachable', async () => {
  // Seed (synthetic) a stored exchange for the owner and a conversation of a second account, directly in the database.
  const db = new DatabaseSync(DATABASE_PATH);
  const owner = (db.prepare('SELECT user_id FROM owner_binding').get() as { user_id: string }).user_id;
  db.prepare("INSERT INTO users (id, email, display_name, password_hash) VALUES ('e2e-other', 'other@example.test', 'Other', 'x')").run();
  db.prepare("INSERT INTO conversations (id, user_id, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')").run(owner);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES ('e2e-m1', '11111111-1111-4111-8111-111111111111', ?, 'user', 'Stored owner question', '2026-01-01T00:00:00.000Z')").run(owner);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at) VALUES ('e2e-m2', '11111111-1111-4111-8111-111111111111', ?, 'assistant', 'Stored owner answer, Sir.', '{\"complete\":true}', '2026-01-01T00:00:01.000Z')").run(owner);
  db.prepare("INSERT INTO conversations (id, user_id, created_at, updated_at) VALUES ('22222222-2222-4222-8222-222222222222', 'e2e-other', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')").run();
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('e2e-x1', '22222222-2222-4222-8222-222222222222', 'e2e-other', 'user', 'Other account secret words')").run();
  // The database itself refuses to attach the owner's message to the other account's conversation.
  expect(() => db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content) VALUES ('e2e-bad', '22222222-2222-4222-8222-222222222222', ?, 'user', 'x')").run(owner)).toThrow(/owner_mismatch/);
  db.close();

  await page.goto('/');
  await expect(page.getByText('Stored owner answer, Sir.')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Stored owner question')).toBeVisible();
  await expect(page.getByText('Other account secret words')).toHaveCount(0);

  // From the page itself (same origin, with the cookie and the CSRF header), another account's conversation is a 404
  // with no data, and a request that names an owner is refused.
  const probe = await page.evaluate(async () => {
    const headers = { 'content-type': 'application/json', 'x-pappu-request': '1' };
    const read = await fetch('/api/v1/assistant/conversations/22222222-2222-4222-8222-222222222222');
    const cont = await fetch('/api/v1/assistant/respond', { method: 'POST', headers, body: JSON.stringify({ conversationId: '22222222-2222-4222-8222-222222222222', message: 'what did they say?' }) });
    const owned = await fetch('/api/v1/assistant/respond', { method: 'POST', headers, body: JSON.stringify({ message: 'hi', userId: 'e2e-other' }) });
    return { read: [read.status, await read.text()], cont: [cont.status, await cont.text()], owned: owned.status };
  });
  expect(probe.read[0]).toBe(404);
  expect(probe.cont[0]).toBe(404);
  expect(probe.owned).toBe(400);
  for (const body of [probe.read[1], probe.cont[1]]) expect(String(body)).not.toContain('Other account secret words');
  await expectClean('server-owned conversation');
});

test('F4: conversations can be switched in the browser, each thread stays separate, and the bar is strictly black on white', async () => {
  // Seed (synthetic) a second conversation for the owner; the first was seeded by the F2.4 test.
  const db = new DatabaseSync(DATABASE_PATH);
  const owner = (db.prepare('SELECT user_id FROM owner_binding').get() as { user_id: string }).user_id;
  db.prepare("INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES ('33333333-3333-4333-8333-333333333333', ?, 'Synthetic budget review', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:01.000Z')").run(owner);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES ('e2e-f4-1', '33333333-3333-4333-8333-333333333333', ?, 'user', 'Synthetic budget question', '2026-02-01T00:00:00.000Z')").run(owner);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at) VALUES ('e2e-f4-2', '33333333-3333-4333-8333-333333333333', ?, 'assistant', 'Synthetic budget answer, Sir.', '{\"complete\":true}', '2026-02-01T00:00:01.000Z')").run(owner);
  const seqs = db.prepare("SELECT seq FROM messages WHERE conversation_id = '33333333-3333-4333-8333-333333333333' ORDER BY seq").all() as { seq: number }[];
  db.close();
  expect(seqs.map((r) => r.seq)).toEqual([1, 2]); // the database numbered them

  await page.goto('/');
  const select = page.getByRole('combobox', { name: 'Conversation' });
  await expect(page.getByText('Synthetic budget answer, Sir.')).toBeVisible(); // the most recent conversation opens
  await expect(page.getByRole('status', { name: /Sync status: Up to date/ })).toBeVisible();
  await select.selectOption('11111111-1111-4111-8111-111111111111');
  await expect(page.getByText('Stored owner answer, Sir.')).toBeVisible();
  await expect(page.getByText('Synthetic budget answer, Sir.')).toHaveCount(0);
  await select.selectOption('33333333-3333-4333-8333-333333333333');
  await expect(page.getByText('Synthetic budget answer, Sir.')).toBeVisible();

  const colours = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('.conversation-bar, .conversation-bar *')) {
      const s = getComputedStyle(el);
      out.push(s.color, s.backgroundColor, s.borderTopColor);
    }
    return [...new Set(out)];
  });
  for (const c of colours) expect(['rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)']).toContain(c);
  await expectClean('conversations');
});

test('F5: the memory vault works in the browser: remember, correct, history, export download under the strict CSP, black on white', async () => {
  await page.goto('/memory');
  await page.getByLabel('Remember something').fill('Synthetic browser memory about sailing');
  await page.getByRole('button', { name: 'Remember', exact: true }).click();
  const list = page.getByRole('list', { name: 'Memories' });
  await expect(list.getByText('Synthetic browser memory about sailing', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Correct: Synthetic browser memory about sailing' }).click();
  await page.getByLabel('Corrected memory').fill('Synthetic browser memory about sailing and rowing');
  await page.getByLabel('Why (optional)').fill('Added rowing');
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(list.getByText('Synthetic browser memory about sailing and rowing', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'History: Synthetic browser memory about sailing and rowing' }).click();
  await expect(page.getByRole('list', { name: 'History' }).getByText(/Version 1 \(created/)).toBeVisible();

  // F10.9: the export is encrypted by default, under a passphrase typed twice; it opens with that passphrase alone.
  const download = page.waitForEvent('download');
  const exportForm = page.getByRole('form', { name: 'Export memories (encrypted)' });
  await exportForm.getByLabel('Export passphrase').fill('synthetic browser export passphrase');
  await exportForm.getByLabel('Repeat the passphrase').fill('synthetic browser export passphrase');
  await exportForm.getByRole('button', { name: 'Export (encrypted)' }).click();
  const form = page.getByRole('form', { name: 'Confirm with your password' });
  if (await form.isVisible().catch(() => false)) {
    await form.getByLabel('Password').fill(OWNER.password);
    await form.getByRole('button', { name: 'Confirm' }).click();
  }
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^evie-memories-\d{4}-\d{2}-\d{2}\.encrypted\.json$/);
  const fileText = await (await import('node:fs/promises')).readFile((await file.path())!, 'utf8');
  expect(fileText).not.toContain('sailing'); // the memory text is not readable in the file
  const { openExport } = await import('../../api/src/crypto/export-envelope');
  const opened = await openExport(fileText, 'synthetic browser export passphrase');
  const exported = opened.archive as { format: string; memories: { versions: unknown[] }[] };
  expect(exported.format).toBe('evie-memory-export');
  expect(exported.memories[0]!.versions).toHaveLength(2);

  const colours = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('section, section *')) {
      const s = getComputedStyle(el);
      out.push(s.color, s.backgroundColor, s.borderTopColor);
    }
    return [...new Set(out)];
  });
  for (const c of colours) expect(['rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)']).toContain(c);
  await expectClean('memory vault');
});

test('F6: the life timeline and graph work in the browser: record, relate, change, inspect history, under the strict CSP, black on white', async () => {
  await page.goto('/life');
  const form = page.getByRole('form', { name: 'Record something' });
  await form.getByLabel('Type').selectOption('place');
  await form.getByLabel(/Record a person/).fill('Synthetic browser harbour');
  await form.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Record details' }).getByRole('heading', { name: 'Synthetic browser harbour' })).toBeVisible();
  await form.getByLabel('Type').selectOption('preference');
  await form.getByLabel(/Record a person/).fill('Synthetic browser preference for sailing');
  await form.getByLabel('When (leave empty if unknown)').fill('2015');
  await form.getByLabel('Date precision').selectOption('year');
  await form.getByRole('button', { name: 'Record', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Record details' });
  await expect(panel.getByRole('heading', { name: 'Synthetic browser preference for sailing' })).toBeVisible();
  // It changed: a new state, the earlier one kept as history.
  await panel.getByRole('button', { name: 'It changed' }).click();
  const change = panel.getByRole('form', { name: 'Record a change' });
  await change.getByLabel('Title').fill('Synthetic browser preference for rowing');
  await change.getByLabel(/When it happened/).fill('2021-04');
  await change.getByLabel('Date precision').selectOption('month');
  await change.getByRole('button', { name: 'Save' }).click();
  const history = panel.getByRole('list', { name: 'History' });
  await expect(history.getByText(/2015: Synthetic browser preference for sailing \(recorded, earlier\)/)).toBeVisible();
  await expect(history.getByText(/2021-04: Synthetic browser preference for rowing \(changed, current\)/)).toBeVisible();
  // A relationship with its evidence.
  const add = panel.getByRole('form', { name: 'Add a relationship' });
  await add.getByLabel('Relationship').selectOption('relates_to');
  await add.getByLabel('Other record', { exact: true }).selectOption({ label: 'Place: Synthetic browser harbour' });
  await add.getByRole('button', { name: 'Add relationship' }).click();
  await expect(panel.getByRole('list', { name: 'Relationships' }).getByText(/owner-stated/)).toBeVisible();
  // The timeline places both states at their own dates; the undated place is listed apart.
  await page.getByRole('button', { name: 'Close' }).click();
  const tl = page.getByRole('list', { name: 'Timeline' });
  await expect(tl.getByRole('listitem')).toHaveCount(2);
  await expect(tl.getByRole('listitem').first()).toContainText('Synthetic browser preference for sailing');
  await expect(page.getByRole('list', { name: 'Date unknown' }).getByText('Synthetic browser harbour')).toBeVisible();
  // Nothing in the database was created for another owner, and the audit has no text.
  const db = new DatabaseSync(DATABASE_PATH);
  try {
    const audit = db.prepare("SELECT metadata FROM audit_logs WHERE event LIKE 'life.%'").all() as { metadata: string }[];
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audit)).not.toMatch(/sailing|rowing|harbour/);
  } finally {
    db.close();
  }

  const colours = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('section, section *')) {
      const s = getComputedStyle(el);
      out.push(s.color, s.backgroundColor, s.borderTopColor);
    }
    return [...new Set(out)];
  });
  for (const c of colours) expect(['rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)']).toContain(c);
  await expectClean('life');
});

test('F2.6: every permission starts off; turning one on is owner-only, password-checked, and changes only that one', async () => {
  await page.goto('/settings');
  const card = page.locator('.panel').filter({ hasText: 'Everything is off unless you turn it on' });
  await expect(card.getByRole('button', { name: 'Prepare preferences: off' })).toBeVisible();
  await expect(card.locator('button[aria-pressed="true"]')).toHaveCount(0);
  await card.getByRole('button', { name: 'Prepare preferences: off' }).click();
  const form = card.getByRole('form', { name: 'Confirm with your password' });
  if (await form.isVisible().catch(() => false)) {
    await form.getByLabel('Password').fill(OWNER.password);
    await form.getByRole('button', { name: 'Confirm' }).click();
  }
  await expect(card.getByRole('button', { name: 'Prepare preferences: on' })).toBeVisible();
  await expect(card.locator('button[aria-pressed="true"]')).toHaveCount(1);
  const db = new DatabaseSync(DATABASE_PATH);
  const rows = db.prepare("SELECT capability, resource, state FROM owner_permissions WHERE state <> 'revoked'").all();
  const audited = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'permission.granted'").get() as { n: number };
  db.close();
  expect(rows).toEqual([{ capability: 'prepare', resource: 'preferences', state: 'enabled' }]);
  expect(audited.n).toBe(1);
  // A request from page script that claims a permission or an approval is refused.
  const forged = await page.evaluate(async () => {
    const res = await fetch('/api/v1/actions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pappu-request': '1' }, body: JSON.stringify({ type: 'preference.add', payload: { text: 'x' }, status: 'approved' }) });
    return res.status;
  });
  expect(forged).toBe(400);
  await expectClean('permissions');
});

test('F2.7: the owner sees the security status without any secret value, and an emergency switch stops the capability at once', async () => {
  await page.goto('/settings');
  const card = page.locator('.panel').filter({ hasText: 'Emergency switches' });
  await expect(card.getByText('AUDIT_KEYS')).toBeVisible();
  await expect(card.getByText('Set (a1)')).toBeVisible();
  // Section 12: the deletion journal is configured (its own key) and healthy, so no "deleting is paused" warning.
  await expect(card.getByText('DELETION_JOURNAL_KEYS')).toBeVisible();
  await expect(card.getByText('Set (j1)')).toBeVisible();
  await expect(page.getByText(/Deleting is paused|deletion journal is not configured/)).toHaveCount(0);
  // Recording is not built: always off, no control. Integrations (F8, local mock providers only) is available, OFF by
  // default, and only the owner can switch it on.
  await expect(card.getByText('Not built yet: always off.')).toHaveCount(1);
  await expect(card.getByRole('button', { name: /Recording/ })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Switch on: Integrations (local mock providers only)' })).toBeVisible();
  const html = await page.content();
  for (const fragment of ['e2e-synthetic-audit-key', 'e2e-synthetic-journal-key', 'e2e-synthetic-device-key', 'e2e-synthetic-throttle-key', 'e2e-synthetic-session-secret', 'e2e-synthetic-bootstrap']) expect(html).not.toContain(fragment);

  const confirm = async () => {
    const form = card.getByRole('form', { name: 'Confirm with your password' });
    if (await form.isVisible().catch(() => false)) {
      await form.getByLabel('Password').fill(OWNER.password);
      await form.getByRole('button', { name: 'Confirm' }).click();
    }
  };
  await card.getByRole('button', { name: 'Switch off: Granting permissions' }).click();
  await confirm();
  await expect(card.getByRole('button', { name: 'Switch on: Granting permissions' })).toBeVisible();
  // Enforced by the server, not the page: a direct request is refused.
  const refused = await page.evaluate(async () => {
    const res = await fetch('/api/v1/permissions', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-pappu-request': '1' }, body: JSON.stringify({ capability: 'read', resource: 'email', state: 'enabled' }) });
    return { status: res.status, code: ((await res.json()) as { error: { code: string } }).error.code };
  });
  expect(refused).toEqual({ status: 503, code: 'capability_disabled' });
  await card.getByRole('button', { name: 'Switch on: Granting permissions' }).click();
  await confirm();
  await expect(card.getByRole('button', { name: 'Switch off: Granting permissions' })).toBeVisible();
  const db = new DatabaseSync(DATABASE_PATH);
  const events = db.prepare("SELECT event FROM audit_logs WHERE event LIKE 'security.switch_%' ORDER BY chain_seq").all() as { event: string }[];
  db.close();
  expect(events.map((e) => e.event)).toEqual(['security.switch_disabled', 'security.switch_enabled']);
  await expectClean('security status');
});

test('F2.5: the owner sees the audit log verified, and the database refuses to rewrite it', async () => {
  await page.goto('/settings');
  await expect(page.getByText(/\d+ entries, verified/)).toBeVisible();
  const res = await page.request.get('/api/v1/health/details');
  const body = (await res.json()) as { checks: { audit: { status: string; entries: number; failureCount: number } } };
  expect(body.checks.audit).toMatchObject({ status: 'verified', failureCount: 0 });
  expect(body.checks.audit.entries).toBeGreaterThan(1);
  const text = JSON.stringify(body);
  expect(text).not.toContain('e2e-synthetic-audit-key');
  expect(text).not.toContain('owner@example.test');
  const db = new DatabaseSync(DATABASE_PATH);
  expect(() => db.prepare("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2").run()).toThrow(/append_only/);
  expect(() => db.prepare('DELETE FROM audit_logs').run()).toThrow(/append_only/);
  db.close();
  await expectClean('audit verification');
});

test('signing out deletes the cookie, and the old token no longer works anywhere', async ({ playwright }) => {
  const token = (await sessionCookies())[0]!.value;
  await page.goto('/settings');
  await page.locator('.panel').filter({ hasText: 'Signed in as' }).getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  expect(await sessionCookies()).toEqual([]);

  // Replaying the captured token from a fresh client fails: the server revoked the session. (Sent as a raw Cookie
  // header: the browser itself refuses to store a __Host-/Secure cookie for http:// even through DevTools.)
  const replay = await playwright.request.newContext({ baseURL: APP_ORIGIN });
  const res = await replay.get('/api/v1/auth/me', { headers: { cookie: `${COOKIE}=${token}` } });
  expect(res.status()).toBe(401);
  expect((await res.json()).error.code).toBe('invalid_session');
  await replay.dispose();
  await expectClean('sign-out');
});
