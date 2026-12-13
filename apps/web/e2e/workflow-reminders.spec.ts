import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from '../playwright.config';

// R6 in the real production build (Chromium, headless): owner reminders and browser notifications. Synthetic data, no
// network beyond loopback. Runs after security.spec.ts, which created the synthetic owner (files run in name order).
//
// What this verifies, and what it does not: that the page asks for permission only on the owner's button press, and
// that with permission granted (by the test harness, standing in for the owner's "Allow") a reminder that falls due
// while EVIE is open is handed to the browser as a notification through the service worker (read back with
// getNotifications()). It does NOT verify that an operating system displays it (headless), any browser other than
// Chromium, or anything while EVIE is closed (there is no push).
//
// This file runs in full Chromium's headless mode (channel 'chromium'): Playwright's default headless shell reports
// Notification.permission as 'denied' even after the permission is granted, so it cannot exercise this at all.
test.use({ channel: 'chromium' });

const OWNER = { email: 'owner@example.test', password: 'e2e synthetic passphrase 1' };

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
}

const inboxCheck = (page: Page) => page.waitForResponse((r) => r.url().includes('/api/v1/notifications?view=inbox') && r.status() === 200);
const shownByBrowser = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return registration ? (await registration.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag })) : null;
  });

test('R6: a reminder falling due while EVIE is open is shown by the browser (title and short line only); every version is kept; erasure removes it', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: APP_ORIGIN });
  await context.grantPermissions(['notifications'], { origin: APP_ORIGIN });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (msg) => /Content Security Policy|Trusted Type|Refused to/i.test(msg.text()) && problems.push(msg.text()));
  await page.clock.install(); // the page's timers only: the server keeps real time
  await signIn(page);

  await page.goto('/settings');
  const group = page.getByRole('group', { name: 'Browser notifications' });
  await expect(group.getByText(/Allowed in this browser\./)).toBeVisible();
  await expect(group.getByRole('button', { name: 'Allow in this browser' })).toHaveCount(0);
  await group.getByRole('button', { name: 'Show in the browser: off' }).click();
  const firstCheck = inboxCheck(page);
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByText('Preferences saved.')).toBeVisible();
  await firstCheck; // the first check only remembers what is already there
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  expect(await shownByBrowser(page)).toEqual([]);

  // A reminder for this minute (UTC), added in Tasks.
  await page.goto('/tasks');
  await inboxCheck(page);
  if (new Date().getUTCSeconds() > 50) await page.waitForTimeout(12_000);
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 16);
  const form = page.getByRole('form', { name: 'New reminder' });
  await form.getByLabel('Remind me to').fill('Synthetic: e2e private reminder words');
  await form.getByLabel('Date').fill(date);
  await form.getByLabel('Time', { exact: true }).fill(time);
  await form.getByLabel('Time zone').fill('UTC');
  await form.getByRole('button', { name: 'Add reminder' }).click();
  await expect(page.getByText('Reminder added.')).toBeVisible();
  const scheduled = page.getByRole('list', { name: 'Scheduled reminders' });
  await expect(scheduled.getByText('Synthetic: e2e private reminder words')).toBeVisible();

  // The next check (a minute later on the page's clock) finds it due and hands it to the browser.
  const next = inboxCheck(page);
  await page.clock.fastForward(61_000);
  // The check is marked as background, so it never extends the session's idle timeout.
  expect((await next).request().headers()['x-evie-background']).toBe('1');
  await expect.poll(() => shownByBrowser(page), { timeout: 15_000 }).toEqual([
    { title: `Reminder for ${time}`, body: `You set it for ${date} ${time} (UTC). Its text is shown in EVIE. Complete, edit or cancel it in Tasks, Reminders.`, tag: expect.stringMatching(/^evie-/) },
  ]);
  // Once: later checks do not show it again.
  const again = inboxCheck(page);
  await page.clock.fastForward(61_000);
  await again;
  expect((await shownByBrowser(page))!.length).toBe(1);

  // In the app: the reminder's text is shown (read live), and the reminder says it was sent.
  await page.reload();
  await expect(scheduled.getByText(/Sent /)).toBeVisible();
  await scheduled.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('form', { name: 'Edit reminder' });
  await edit.getByLabel('Remind me to').fill('Synthetic: e2e reminder, edited');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Reminder changed. The earlier version is kept.')).toBeVisible();
  await scheduled.getByText('History (2 versions)').click();
  await expect(scheduled.getByText(/Created .*"Synthetic: e2e private reminder words"/)).toBeVisible();
  await scheduled.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Marked done.')).toBeVisible();
  await expect(page.getByText('Done and cancelled (1)')).toBeVisible();

  await page.goto('/settings');
  const inbox = page.getByRole('list', { name: 'Notifications' });
  await expect(inbox.getByText(`Reminder for ${time}`)).toBeVisible();
  await expect(inbox.getByText('About the reminder "Synthetic: e2e reminder, edited"')).toBeVisible();

  // Erased for good: gone from Tasks, and the notification in history has nothing left to show about it.
  await page.goto('/tasks');
  await page.getByText('Done and cancelled (1)').click();
  await page.getByRole('list', { name: 'Done and cancelled reminders' }).getByRole('button', { name: 'Erase for good' }).click();
  await expect(page.getByText('Erased for good: its text and history are gone.')).toBeVisible();
  await expect(page.getByText(/Synthetic: e2e (private reminder words|reminder, edited)/)).toHaveCount(0);
  await page.goto('/settings');
  await expect(inbox.getByText(`Reminder for ${time}`)).toBeVisible();
  await expect(inbox.getByText('About the reminder (deleted since)')).toBeVisible();
  await expect(page.getByText(/Synthetic: e2e (private reminder words|reminder, edited)/)).toHaveCount(0);
  expect(problems).toEqual([]);
  await context.close();
});

test('R6: without permission nothing is asked on load; pressing "Allow" asks once, and a refusal is explained', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: APP_ORIGIN });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const original = Notification.requestPermission.bind(Notification);
    (window as unknown as { __asked: number }).__asked = 0;
    Notification.requestPermission = (...args: []) => {
      (window as unknown as { __asked: number }).__asked++;
      return original(...args);
    };
  });
  await signIn(page);
  await page.goto('/settings');
  const group = page.getByRole('group', { name: 'Browser notifications' });
  await expect(group.getByText(/Not allowed in this browser yet\. Nothing is asked until you press the button\./)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(0);
  await group.getByRole('button', { name: 'Allow in this browser' }).click();
  // Headless Chromium answers a permission question it cannot show by refusing it.
  await expect(group.getByText(/Blocked for EVIE in this browser\. EVIE cannot ask again/)).toBeVisible();
  await expect(group.getByRole('button', { name: 'Allow in this browser' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(1);
  await context.close();
});
