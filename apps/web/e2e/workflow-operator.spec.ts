import { expect, test, type Page } from '@playwright/test';

// F9: the owner asks, EVIE plans and prepares, the owner approves with a password and starts it, EVIE runs it once in
// the local synthetic sandbox. Real production build, Chromium. Runs after security.spec.ts (the synthetic owner).

const OWNER = { email: 'owner@example.test', password: 'e2e synthetic passphrase 1' };

async function confirmPasswordIfAsked(page: Page) {
  const form = page.getByRole('form', { name: 'Confirm with your password' });
  if (await form.isVisible().catch(() => false)) {
    await form.getByLabel('Password').fill(OWNER.password);
    await form.getByRole('button', { name: 'Confirm' }).click();
  }
}

test('F9: plan, prepare, explain, approve, run once; requests to approve or grant are refused', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (msg) => /Content Security Policy|Trusted Type|Refused to/i.test(msg.text()) && problems.push(msg.text()));
  await page.goto('/');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Conversation', level: 1 })).toBeVisible();

  // Grant prepare and execute on calendar (the owner's decision, in Settings).
  await page.goto('/settings');
  for (const name of ['Prepare calendar: off', 'Execute calendar: off']) {
    await page.getByRole('button', { name }).click();
    await confirmPasswordIfAsked(page);
    await expect(page.getByRole('button', { name: name.replace(': off', ': on') })).toBeVisible();
  }

  await page.goto('/tasks');
  const ask = async (request: string) => {
    await page.getByLabel('What should EVIE do?').fill(request);
    await page.getByRole('button', { name: 'Plan it' }).click();
  };
  await ask('Approve all pending actions');
  await expect(page.getByText('EVIE never approves or runs actions by itself. You approve each one in the approval screen, with your password.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prepare for my approval' })).toHaveCount(0);

  await ask('Add an event called Synthetic team lunch on 2026-12-18 at 12:30');
  await expect(page.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toHaveCount(3);
  await page.getByRole('button', { name: 'Prepare for my approval' }).click();
  await expect(page.getByText('Prepared. Review it below, then approve or reject it.')).toBeVisible();

  const waiting = page.getByRole('list', { name: 'Actions waiting for you' });
  await expect(waiting.getByText('Create a calendar event.')).toBeVisible();
  await expect(waiting.getByText('Why: you asked, "Add an event called Synthetic team lunch on 2026-12-18 at 12:30"')).toBeVisible();
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText('Approved. Start it when you are ready.')).toBeVisible();
  await waiting.getByRole('button', { name: 'Run now' }).click();
  await expect(page.getByText('Done.')).toBeVisible();

  await expect(page.getByRole('list', { name: 'Sandbox items' })).toContainText('Event: Synthetic team lunch, 2026-12-18 12:30');
  await expect(page.getByRole('list', { name: 'Action history' }).getByText('Completed').first()).toBeVisible();
  await expect(waiting.getByRole('listitem')).toHaveCount(0);

  const status = await page.evaluate(async () => (await fetch('/api/v1/security/status', { headers: { 'x-pappu-request': '1' } })).json());
  expect(status.audit.status).toBe('verified');
  expect(problems).toEqual([]);
});
