import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN } from '../playwright.config';

// F7 phone layouts, run by the `android-emulated` (Pixel 7) and `iphone-size-emulated-in-chromium` (iPhone 13 size and
// user agent) projects. EMULATION in Chromium: real layout, touch and viewport, but not a real phone, and for the
// iPhone not Safari's WebKit engine. It shows the layout holds at phone sizes; it does not replace a real-device check.

const OWNER = { email: 'owner@example.test', password: 'e2e synthetic passphrase 1' };
const ROUTES = [['/', 'Conversation'], ['/today', 'Today'], ['/memory', 'Memory'], ['/life', 'Life'], ['/library', 'Library'], ['/tasks', 'Tasks'], ['/settings', 'Settings']] as const;

let context: BrowserContext;
let page: Page;
test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ browser }, info) => {
  const use = info.project.use;
  context = await browser.newContext({ baseURL: APP_ORIGIN, viewport: use.viewport, userAgent: use.userAgent, deviceScaleFactor: use.deviceScaleFactor, isMobile: use.isMobile, hasTouch: use.hasTouch });
  page = await context.newPage();
});
test.afterAll(async () => context.close());

/** Layout problems a phone user would hit, measured in the real (emulated) layout. */
async function layoutProblems(p: Page): Promise<string[]> {
  return p.evaluate(() => {
    const out: string[] = [];
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > vw) {
      out.push(`horizontal overflow: ${document.documentElement.scrollWidth} > ${vw}`);
      for (const el of document.querySelectorAll('body *')) {
        const r = el.getBoundingClientRect();
        if (r.right > vw + 0.5) out.push(`wider than the screen: ${el.tagName}.${el.className} (${Math.round(r.right)})`);
      }
    }
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.closest('.visually-hidden');
    };
    const name = (el: Element) => (el.getAttribute('aria-label') || (el as HTMLInputElement).labels?.[0]?.textContent || el.textContent || '').trim();
    for (const el of document.querySelectorAll('button, a[href], input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea, summary')) {
      if (!visible(el) || el.classList.contains('skip-link')) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.5) out.push(`tap target ${Math.round(r.height)}px: ${el.tagName} "${name(el).slice(0, 40)}"`);
      if (r.right > vw + 0.5 || r.left < -0.5) out.push(`off screen: ${el.tagName} "${name(el).slice(0, 40)}"`);
      if (!name(el) && !(el as HTMLInputElement).placeholder) out.push(`no accessible name: ${el.tagName}#${el.id}`);
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`input text under 16px (iOS zooms): ${el.tagName}#${el.id}`);
    }
    for (const el of document.querySelectorAll('input[type=checkbox], input[type=radio]')) {
      if (visible(el) && !(el as HTMLInputElement).labels?.length && !el.getAttribute('aria-label')) out.push(`unlabelled ${el.getAttribute('type')}`);
    }
    const allowed = new Set(['rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)']);
    for (const el of document.querySelectorAll('body, body *')) {
      const s = getComputedStyle(el);
      for (const c of [s.color, s.backgroundColor, s.borderTopColor, s.borderBottomColor, s.outlineColor]) if (!allowed.has(c)) out.push(`colour ${c} on ${el.tagName}.${el.className}`);
      if (s.backgroundImage !== 'none') out.push(`background image on ${el.tagName}.${el.className}`);
    }
    if (document.querySelectorAll('h1').length !== 1) out.push('not exactly one h1');
    return [...new Set(out)];
  });
}

test('sign-in fits the phone screen, with 16px inputs and 44px tap targets', async () => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  expect(await layoutProblems(page)).toEqual([]);
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).tap();
  await expect(page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
});

test('every page fits the phone screen: no sideways scrolling, reachable bottom navigation, black and white only', async () => {
  for (const [path, heading] of ROUTES) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(await layoutProblems(page), path).toEqual([]);
    const nav = await page.getByRole('navigation', { name: 'Primary' }).boundingBox();
    const viewport = page.viewportSize()!;
    expect(nav, path).not.toBeNull();
    expect(nav!.y + nav!.height, `${path}: bottom bar inside the screen`).toBeLessThanOrEqual(viewport.height);
  }
  // Tapping through the bottom bar.
  for (const [, heading] of ROUTES.slice(1)) {
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: heading }).tap();
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
  }
});

test('Life → Goals: the goal reviews fit the phone screen, black and white only (Principle 16)', async () => {
  await page.goto('/life');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Reviews', level: 2 })).toBeVisible();
  await page.waitForLoadState('networkidle');
  for (const kind of ['Daily review', 'Monthly review', 'Lifelong review']) {
    await page.getByRole('button', { name: kind }).click();
    await expect(page.getByRole('heading', { name: /^Completed/ })).toBeVisible();
    expect(await layoutProblems(page), kind).toEqual([]);
  }
});

test('the bottom bar steps aside while typing a message, and returns afterwards', async () => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await expect(nav).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message' });
  if (await box.isDisabled()) {
    // AI is disabled in this suite, so the composer is disabled and cannot take focus: check the rule on a stand-in.
    await box.evaluate((el) => ((el as HTMLTextAreaElement).disabled = false));
  }
  await box.focus();
  await expect(nav).toBeHidden();
  await box.blur();
  await expect(nav).toBeVisible();
});

test('Life: the back gesture closes an open record instead of leaving the page', async () => {
  await page.goto('/life');
  await page.getByLabel('Record a person, place, event, goal, decision, preference …').fill('Synthetic F7 phone record');
  await page.getByRole('button', { name: 'Record', exact: true }).tap();
  const details = page.getByRole('region', { name: 'Record details' });
  await expect(details).toBeVisible();
  await expect(page).toHaveURL(/\/life\?record=/);
  expect(await layoutProblems(page)).toEqual([]);
  await page.goBack();
  await expect(details).toBeHidden();
  await expect(page).toHaveURL(/\/life$/);
  await expect(page.getByRole('heading', { name: 'Life', level: 1 })).toBeVisible();
});

test('Settings: this device is identified, and every device can be signed out with a full-size button', async () => {
  await page.goto('/settings');
  const devicesPanel = page.locator('.panel').filter({ hasText: 'Devices signed in to PAPPU' });
  await expect(devicesPanel.getByText('This device')).toBeVisible();
  for (const button of await devicesPanel.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  expect(await layoutProblems(page)).toEqual([]);
  expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie }))).toEqual({ local: 0, session: 0, cookie: '' });
});
