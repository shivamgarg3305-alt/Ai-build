import { DatabaseSync } from 'node:sqlite';
import { devices, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, DATABASE_PATH } from '../playwright.config';

// F7: one owner on two devices, and the installed app (service worker, offline page). The production build on the
// real Node server, in Chromium. Runs after security.spec.ts, which created the synthetic owner.
//
// "Phone" here is Chromium with the Pixel 7 viewport, touch and user agent: an EMULATION, not a real Android device.
// iPhone Safari (WebKit) is not installed in this environment and is not tested here.

const OWNER = { email: 'owner@example.test', password: 'e2e synthetic passphrase 1' };
const PRECACHED = ['/offline.html', '/offline.css', '/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];
const CONVERSATION = '77777777-7777-4777-8777-777777777777';

type Violation = { directive: string; blocked: string; source: string };
const COLLECTOR = () => {
  (window as unknown as { __csp: Violation[] }).__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => (window as unknown as { __csp: Violation[] }).__csp.push({ directive: e.effectiveDirective, blocked: e.blockedURI, source: `${e.sourceFile}:${e.lineNumber}` }), true);
};

interface Device { context: BrowserContext; page: Page; problems: string[] }
async function device(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}): Promise<Device> {
  const context = await browser.newContext({ ...options, baseURL: APP_ORIGIN });
  await context.addInitScript(COLLECTOR);
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (msg) => {
    if (/Content Security Policy|Trusted Type|Refused to/i.test(msg.text())) problems.push(msg.text());
  });
  page.on('pageerror', (error) => problems.push(String(error)));
  return { context, page, problems };
}
async function signIn(d: Device) {
  await d.page.goto('/');
  await d.page.getByLabel('Email').fill(OWNER.email);
  await d.page.getByLabel('Password').fill(OWNER.password);
  await d.page.getByRole('button', { name: 'Sign in' }).click();
  await expect(d.page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
}
async function expectClean(d: Device, label: string) {
  await d.page.waitForTimeout(150);
  expect(await d.page.evaluate(() => (window as unknown as { __csp?: Violation[] }).__csp ?? []), `${label}: CSP violations`).toEqual([]);
  expect(d.problems, `${label}: console / page errors`).toEqual([]);
}
/** What the device would see when it comes back to the foreground (the app listens for focus and visibility). */
const comeBack = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event('focus')));
const owner = () => {
  const db = new DatabaseSync(DATABASE_PATH);
  const id = (db.prepare('SELECT user_id FROM owner_binding').get() as { user_id: string }).user_id;
  return { db, id };
};

let laptop: Device;
let phone: Device;

test.describe.configure({ mode: 'serial' });
test.afterAll(async () => {
  await laptop?.context.close();
  await phone?.context.close();
});

test('F7 installed app: the service worker registers under the strict CSP and Trusted Types, and caches nothing private', async ({ browser }) => {
  laptop = await device(browser);
  await signIn(laptop);
  const p = laptop.page;
  expect(await p.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL)).toBe(`${APP_ORIGIN}/sw.js`);
  await p.reload();
  await expect(p.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
  expect(await p.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(`${APP_ORIGIN}/sw.js`);
  // Use the app: every page loads its private data from the API while the worker is in control.
  await p.getByRole('textbox', { name: 'Message' }).waitFor({ state: 'attached' });
  for (const [path, heading] of [['/memory', 'Memory'], ['/life', 'Life'], ['/settings', 'Settings'], ['/', 'Conversation']] as const) {
    await p.goto(path);
    await expect(p.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
  }
  await p.waitForLoadState('networkidle');

  // Every cached entry is a public, content-hashed asset or a precached public file. No API response, no app page.
  const cached = await p.evaluate(async () => {
    const out: string[] = [];
    for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) out.push(`${name} ${new URL(req.url).pathname}`);
    return out;
  });
  const names = new Set(cached.map((c) => c.split(' ')[0]));
  expect(names.size).toBe(1);
  expect([...names][0]).toMatch(/^evie-[0-9a-f]{16}$/);
  const paths = cached.map((c) => c.split(' ')[1]!);
  for (const path of PRECACHED) expect(paths).toContain(path);
  for (const path of paths) expect(PRECACHED.includes(path) || /^\/assets\/[\w-]+\.(js|css)$/.test(path), path).toBe(true);
  expect(paths.some((path) => path.startsWith('/api'))).toBe(false);

  // Nothing in browser storage, and the session cookie is invisible to script.
  expect(await p.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    idb: (await indexedDB.databases()).length,
    cookie: document.cookie,
  }))).toEqual({ local: 0, session: 0, idb: 0, cookie: '' });

  // The worker script is always revalidated (so updates are found), with its build id filled in.
  const sw = await p.request.get('/sw.js');
  expect(sw.headers()['cache-control']).toBe('no-cache');
  expect(sw.headers()['content-type']).toMatch(/javascript/);
  const body = await sw.text();
  expect(body).toMatch(/const BUILD = '[0-9a-f]{16}'/);
  expect(body).not.toContain('__EVIE_BUILD__');
  const manifest = await p.request.get('/manifest.webmanifest');
  expect(manifest.headers()['content-type']).toMatch(/application\/manifest\+json/);
  expect((await manifest.json()).name).toBe('EVIE');
  await expectClean(laptop, 'service worker');
});

test('F7 offline: the app says so, a new page load shows the honest offline page (no private data), and it recovers', async () => {
  const p = laptop.page;
  await laptop.context.setOffline(true);
  await expect(p.getByText('You are offline.')).toBeVisible();
  await p.goto('/memory');
  await expect(p.getByRole('heading', { name: 'You are offline', level: 1 })).toBeVisible();
  await expect(p.getByText('not available while you are offline')).toBeVisible();
  await expect(p.locator('#root')).toHaveCount(0); // the app itself is not served from a cache
  await laptop.context.setOffline(false);
  await p.getByRole('link', { name: 'Try again' }).click();
  await expect(p.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
  await expect(p.getByText('You are offline.')).toHaveCount(0);
  await expectClean(laptop, 'offline');
});

test('F7 two devices: a rename and new messages reach the other device; a stale rename is refused; a delete propagates', async ({ browser }) => {
  phone = await device(browser, { ...devices['Pixel 7'] });
  await signIn(phone);
  const { db, id } = owner();
  db.prepare("INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, 'Synthetic F7 trip', '2026-12-03T00:00:00.000Z', '2030-01-01T00:00:00.000Z')").run(CONVERSATION, id);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES ('e2e-f7-1', ?, ?, 'user', 'Synthetic F7 question', '2026-12-03T00:00:00.000Z')").run(CONVERSATION, id);
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, metadata, created_at) VALUES ('e2e-f7-2', ?, ?, 'assistant', 'Synthetic F7 answer, Sir.', '{\"complete\":true}', '2026-12-03T00:00:01.000Z')").run(CONVERSATION, id);
  for (const d of [laptop, phone]) {
    await d.page.goto('/');
    await d.page.getByRole('combobox', { name: 'Conversation' }).selectOption(CONVERSATION);
    await expect(d.page.getByText('Synthetic F7 answer, Sir.')).toBeVisible();
  }
  // The phone renames; the laptop sees it when it comes back to the foreground.
  await phone.page.getByRole('button', { name: 'Rename' }).click();
  await phone.page.getByLabel('New name').fill('Renamed on the phone');
  await phone.page.getByRole('button', { name: 'Save' }).click();
  await expect(phone.page.getByRole('option', { name: 'Renamed on the phone' })).toHaveCount(1);
  await comeBack(laptop.page);
  await expect(laptop.page.getByRole('option', { name: 'Renamed on the phone' })).toHaveCount(1);

  // A message written on the phone (stored directly: AI is disabled in this suite) appears once on the laptop.
  db.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES ('e2e-f7-3', ?, ?, 'user', 'Synthetic F7 follow-up from the phone', '2026-12-03T00:00:02.000Z')").run(CONVERSATION, id);
  await comeBack(laptop.page);
  await expect(laptop.page.getByText('Synthetic F7 follow-up from the phone')).toHaveCount(1);
  await comeBack(laptop.page);
  await expect(laptop.page.getByText('Synthetic F7 follow-up from the phone')).toHaveCount(1); // never duplicated

  // Both open the rename form; the phone saves first; the laptop's rename (of the older name) is refused.
  await laptop.page.getByRole('button', { name: 'Rename' }).click();
  await phone.page.getByRole('button', { name: 'Rename' }).click();
  await phone.page.getByLabel('New name').fill('Second phone name');
  await phone.page.getByRole('button', { name: 'Save' }).click();
  await expect(phone.page.getByRole('option', { name: 'Second phone name' })).toHaveCount(1);
  await laptop.page.getByLabel('New name').fill('Laptop name');
  await laptop.page.getByRole('button', { name: 'Save' }).click();
  await expect(laptop.page.getByText('This conversation was renamed on another device.', { exact: false })).toBeVisible();
  await expect(laptop.page.getByRole('option', { name: 'Second phone name' })).toHaveCount(1);
  expect((db.prepare('SELECT title FROM conversations WHERE id = ?').get(CONVERSATION) as { title: string }).title).toBe('Second phone name');
  await laptop.page.getByRole('button', { name: 'Cancel' }).click();

  // The phone deletes it (a recent sign-in, so no password prompt); the laptop drops it on its next sync.
  await phone.page.getByRole('button', { name: 'Delete' }).click();
  await phone.page.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(phone.page.getByText('The conversation was deleted.')).toBeVisible();
  await comeBack(laptop.page);
  await expect(laptop.page.getByText('Synthetic F7 answer, Sir.')).toHaveCount(0);
  await expect(laptop.page.getByRole('option', { name: 'Second phone name' })).toHaveCount(0);
  db.close();
  await expectClean(laptop, 'two devices (laptop)');
  await expectClean(phone, 'two devices (phone)');
});

test('F7 memory: a correction from a device with an older copy is refused and the newer one is shown', async () => {
  await laptop.page.goto('/memory');
  await laptop.page.getByLabel('Remember something').fill('Synthetic F7 home is Pune');
  await laptop.page.getByRole('button', { name: 'Remember' }).click();
  await expect(laptop.page.getByText('Remembered.')).toBeVisible();
  await phone.page.goto('/memory');
  await expect(phone.page.getByText('Synthetic F7 home is Pune').first()).toBeVisible();

  await laptop.page.getByRole('button', { name: 'Correct: Synthetic F7 home is Pune' }).click();
  await phone.page.getByRole('button', { name: 'Correct: Synthetic F7 home is Pune' }).click();
  await phone.page.getByLabel('Corrected memory').fill('Synthetic F7 home is Mumbai');
  await phone.page.getByRole('button', { name: 'Save correction' }).click();
  await expect(phone.page.getByText('Synthetic F7 home is Mumbai').first()).toBeVisible();

  await laptop.page.getByLabel('Corrected memory').fill('Synthetic F7 home is Nagpur');
  await laptop.page.getByRole('button', { name: 'Save correction' }).click();
  await expect(laptop.page.getByText(/changed on another device since you opened it/)).toBeVisible();
  await expect(laptop.page.locator('.memory-item').filter({ hasText: 'Synthetic F7 home is Mumbai' }).first()).toBeVisible();
  await expect(laptop.page.getByLabel('Corrected memory')).toHaveValue('Synthetic F7 home is Nagpur'); // not lost
  const { db } = owner();
  expect(db.prepare("SELECT content FROM memories WHERE content LIKE 'Synthetic F7 home%'").all()).toEqual([{ content: 'Synthetic F7 home is Mumbai' }]);
  // Having seen the newer copy, the laptop saves again: now a deliberate correction of version 2.
  await laptop.page.getByRole('button', { name: 'Save correction' }).click();
  await expect(laptop.page.locator('.memory-item').filter({ hasText: 'Synthetic F7 home is Nagpur' }).first()).toBeVisible();
  // (The item above also contains the open correction form, which already holds this text: wait for the saved state
  // in the database instead of reading it the instant the text is visible.)
  await expect.poll(() => db.prepare("SELECT version, content FROM memories WHERE content LIKE 'Synthetic F7 home%'").all()).toEqual([{ version: 3, content: 'Synthetic F7 home is Nagpur' }]);
  db.close();
  await expectClean(laptop, 'stale memory correction');
});

test('F7 revocation: signing out the phone from the laptop ends it at once, and the phone says why', async () => {
  await laptop.page.goto('/settings');
  await laptop.page.getByRole('button', { name: 'Sign out Chrome on Android' }).first().click();
  await expect(laptop.page.getByText('Chrome on Android was signed out.')).toBeVisible();
  await phone.page.goto('/memory');
  await expect(phone.page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  // A device that was still open (no reload) notices on its next request and explains it.
  await phone.page.close();
  const fresh = await phone.context.newPage();
  phone.page = fresh;
  await signIn(phone);
  await laptop.page.reload();
  await laptop.page.getByRole('button', { name: 'Sign out Chrome on Android' }).first().click();
  await expect(laptop.page.getByText('Chrome on Android was signed out.')).toBeVisible();
  await phone.page.getByRole('link', { name: 'Memory' }).click();
  await expect(phone.page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  await expect(phone.page.getByText('Your session on this device has ended.')).toBeVisible();
  expect(await phone.page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie }))).toEqual({ local: 0, session: 0, cookie: '' });
  // The revoked device's browser may still hold its (HttpOnly) cookie; the server refuses that token everywhere.
  for (const cookie of (await phone.context.cookies(APP_ORIGIN)).filter((c) => c.name === '__Host-pappu_session')) {
    const replay = await laptop.page.request.get('/api/v1/memories', { headers: { cookie: `__Host-pappu_session=${cookie.value}` } });
    expect(replay.status()).toBe(401);
    expect(await replay.text()).not.toMatch(/Synthetic F7 home/);
  }
  await expectClean(laptop, 'revocation (laptop)');
});
