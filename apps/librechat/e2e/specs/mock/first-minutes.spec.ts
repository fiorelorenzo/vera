/**
 * TENANT-ONLY: a new account walks its first screens to the composer (`docs/develop/head/new-chat.md`, "The first minutes").
 * The suite makes accounts without them (`TENANT_FIRST_MINUTES=false`), so this one puts its own account where a new one starts;
 * making and ending them is `api/server/routes/__tests__/tenantFirstMinutes.spec.js`. The mock head has no first agent, so what
 * the two screens about her read is answered here.
 */
import type { User } from '../../types';
import cleanupUser from '../../setup/cleanupUser';
import { expect, test } from './fixtures';
import { NEW_CHAT_PATH } from './helpers';
import { withMongo } from './db';

const user: User = {
  email: 'first-minutes@example.com',
  name: 'Elisa Fontana',
  password: 'securepassword789',
};

test('a new account walks its first screens to a question in the composer, once', async ({
  browser,
  request,
  baseURL,
}) => {
  await cleanupUser(user);
  const registered = await request.post('/api/auth/register', {
    data: { ...user, confirm_password: user.password },
  });
  expect(registered.ok()).toBeTruthy();
  await withMongo((db) =>
    db
      .collection('users')
      .updateOne(
        { email: user.email },
        { $set: { 'personalization.firstMinutes': 'look', 'personalization.initiative': false } },
      ),
  );

  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, baseURL });
  const page = await context.newPage();
  let answer: Record<string, string> = {};
  await page.route('**/api/tenant/vera', (route) =>
    route.fulfill({
      json: {
        agentId: 'agent_e2e',
        look: { own: {}, starting: null },
        answer,
        off: [],
        services: [],
      },
    }),
  );
  await page.route('**/api/tenant/vera/answer', (route) => {
    answer = { ...answer, ...route.request().postDataJSON() };
    return route.fulfill({ json: { look: {}, answer, off: [] } });
  });

  await page.goto('/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByTestId('login-button').click();

  await expect(page).toHaveURL(/\/welcome\/look$/);
  await expect(page.getByRole('heading', { name: "Hi Elisa, I'm Vera" })).toBeVisible();
  await expect(page.getByTestId('nav-user')).toHaveCount(0);
  await page.getByRole('button', { name: 'Skip' }).click();

  await Promise.all([
    page.waitForResponse('**/api/tenant/vera/answer'),
    page.getByRole('radiogroup', { name: 'Tone' }).getByText('Direct').click(),
  ]);
  await page.reload();
  await expect(page).toHaveURL(/\/welcome\/answer$/);
  await expect(page.getByRole('radio', { name: 'Direct' })).toBeChecked();
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page).toHaveURL(/\/welcome\/notify$/);
  await page.getByRole('button', { name: 'Start' }).click();

  const composer = page.getByRole('textbox', { name: 'Message input' });
  await expect(composer).toHaveValue('Help me plan my week. What do you need to know?');
  await expect(page).toHaveURL(/\/c\/new/);
  await expect(page.getByTestId('still-missing')).toBeVisible();

  await page.goto(NEW_CHAT_PATH);
  await expect(composer).toBeVisible();
  await expect(page).toHaveURL(/\/c\/new/);
  await context.close();
  await cleanupUser(user);
});
