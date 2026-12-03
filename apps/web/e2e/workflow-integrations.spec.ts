import { expect, test, type Page } from '@playwright/test';

// F8: the owner's integration and notification flow in the real production build (Chromium), with the LOCAL MOCK
// calendar only: synthetic data, no network beyond loopback. Runs after security.spec.ts, which created the synthetic
// owner (files run in name order with one worker).

const OWNER = { email: 'owner@example.test', password: 'e2e synthetic passphrase 1' };

async function confirmPasswordIfAsked(page: Page) {
  const form = page.getByRole('form', { name: 'Confirm with your password' });
  if (await form.isVisible().catch(() => false)) {
    await form.getByLabel('Password').fill(OWNER.password);
    await form.getByRole('button', { name: 'Confirm' }).click();
  }
}

test('F8: the owner turns integrations on, connects the mock calendar, grants read, imports, sees quarantine, and disconnects', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (msg) => /Content Security Policy|Trusted Type|Refused to/i.test(msg.text()) && problems.push(msg.text()));
  await page.goto('/');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();
  await page.goto('/settings');

  await expect(page.getByText(/Integrations are switched off/)).toBeVisible();
  // The connection's own entry (notifications about it mention its name too).
  const calendar = page.getByRole('listitem').filter({ hasText: 'A local stand-in for a calendar service' });
  // A disabled button's accessible name also carries the "Unavailable" marker drawn by the stylesheet.
  await expect(calendar.getByRole('button', { name: /^Connect/ })).toBeDisabled();

  await page.getByRole('button', { name: 'Switch on: Integrations (local mock providers only)' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText('Integrations (local mock providers only) is now on.')).toBeVisible();
  await page.reload();

  await calendar.getByRole('button', { name: 'Connect', exact: true }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText('Mock calendar (synthetic) connected. It has no permissions yet.')).toBeVisible();
  await expect(calendar.getByRole('button', { name: /^Execute/ })).toHaveCount(0);

  await calendar.getByRole('button', { name: 'Read Calendar events: off' }).click();
  await confirmPasswordIfAsked(page);
  await expect(calendar.getByRole('button', { name: 'Read Calendar events: on' })).toBeVisible();

  await calendar.getByRole('button', { name: 'Import calendar events' }).click();
  await expect(page.getByText('Imported 5 new, 0 changed, 0 unchanged, 1 quarantined.')).toBeVisible();
  const items = page.getByRole('list', { name: 'Imported items' });
  await expect(items.getByRole('listitem')).toHaveCount(5);
  await expect(items.getByRole('listitem').filter({ hasText: 'Synthetic invitation' }).getByText('Quarantined')).toBeVisible();

  await page.reload();
  const inbox = page.getByRole('list', { name: 'Notifications' });
  await expect(inbox.getByText('Mock calendar (synthetic): content quarantined')).toBeVisible();

  await calendar.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText('Mock calendar (synthetic) disconnected. Its permissions were revoked; imported items were kept.')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Imported items' }).getByRole('listitem')).toHaveCount(5);

  const status = await page.evaluate(async () => (await fetch('/api/v1/security/status', { headers: { 'x-pappu-request': '1' } })).json());
  expect(status.audit.status).toBe('verified');
  expect(problems).toEqual([]);
});
