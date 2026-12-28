/**
 * TENANT-ONLY: teams on the double of their routes (`client/test/teamsDouble.ts`): nothing where the installation has none,
 * and from the quiet line to a team with an invitation on the way. The routes themselves are tested on the head.
 */
import type { Page } from '@playwright/test';
import { createTeamsDouble } from '../../../client/test/teamsDouble';
import type { DoubleSeed, TeamsDouble } from '../../../client/test/teamsDouble';
import { expect, test } from './fixtures';
import { NEW_CHAT_PATH } from './helpers';

const ME = { userId: '000000000000000000000001', name: 'Anna Ferri', email: 'anna@example.com' };

async function serve(page: Page, seed: Partial<DoubleSeed>): Promise<TeamsDouble> {
  const double = createTeamsDouble({ me: ME, ...seed });
  await page.route(/\/api\/tenant\/teams(\/|\?|$)/, (route) => {
    const request = route.request();
    const answer = double.handle(
      request.method(),
      new URL(request.url()).pathname,
      request.postData() ? request.postDataJSON() : undefined,
    );
    return route.fulfill({
      status: answer.status,
      headers: answer.headers,
      ...(answer.body === undefined ? {} : { json: answer.body }),
    });
  });
  return double;
}

test('nothing speaks of teams where the installation has none', async ({ page }) => {
  await serve(page, { off: true, mayMake: true });
  const answered = page.waitForResponse('**/api/tenant/teams');
  await page.goto(NEW_CHAT_PATH);
  await answered;
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
  await expect(page.getByTestId('teams-nearby')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create a team' })).toHaveCount(0);
});

test('the first team is made from under the projects, and somebody is invited to it', async ({
  page,
}) => {
  const double = await serve(page, { mayMake: true });
  await page.goto(NEW_CHAT_PATH);
  await page.getByRole('button', { name: 'Create a team' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Studio Nove');
  await dialog.getByRole('button', { name: 'Create the team' }).click();

  await expect(page).toHaveURL(/\/teams\/[0-9a-f]{24}$/);
  await expect(page.getByRole('heading', { name: 'Studio Nove', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'People' })).toHaveAttribute('aria-selected', 'true');

  await page.getByLabel('Addresses to invite').fill('nora@example.com, anna@example.com');
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  const outcome = page.getByTestId('team-invite-outcome');
  await expect(outcome).toContainText('nora@example.com Invitation sent.');
  await expect(outcome).toContainText('anna@example.com Already in the team.');
  await expect(page.getByTestId('team-people')).toContainText('Invited by Anna Ferri');
  await expect(
    page.getByTestId('teams-nearby').getByRole('link', { name: /Studio Nove/ }),
  ).toBeVisible();
  expect(double.teams[0].invitations.map((invite) => invite.email)).toEqual(['nora@example.com']);
});
