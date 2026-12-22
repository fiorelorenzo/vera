import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH, openSettingsPage } from '../helpers';
import { openAgentBuilder } from '../agents.helpers';
import { probeStyle } from './style.helpers';

/**
 * The shared controls the panels are built from. Every expectation is read off a throwaway element
 * painted with the utility the control is meant to use, so the same assertion holds in light and
 * dark mode and under a custom theme.
 */

test('a number field shows no browser stepper arrows @scenario:number-field-shows-no-browser-stepper', async ({
  page,
}) => {
  await openAgentBuilder(page);
  await page.getByRole('button', { name: 'Advanced', exact: true }).click();

  const field = page.getByRole('spinbutton', { name: 'Max Agent Steps' });
  await expect(field).toBeVisible();
  expect(await field.evaluate((input) => getComputedStyle(input).appearance)).toBe('textfield');

  /** The field is still a number input: the arrow keys step it and the value stays numeric. */
  await field.fill('12');
  await field.press('ArrowUp');
  await expect(field).toHaveValue('13');
});

test.describe('over a dialog', () => {
  /** The conversation menu that opens the share dialog lives in the desktop header; the hover card
   *  and the dialog are the same at any width, so this scenario runs on the desktop layout. */
  test.use({ viewport: { width: 1280, height: 800 } });

  test('an info hover card opened over a dialog draws a medium border @scenario:hover-card-over-dialog-draws-a-medium-border', async ({
    page,
  }) => {
    /* The share dialog this used is now the people picker (LOR-1471), with no info card: the agent API keys dialog
     * has one. Its section shows to a role that may use remote agents, which the harness's role does not. */
    await page.route('**/api/roles/**', async (route) => {
      const response = await route.fetch();
      const role = await response.json();
      await route.fulfill({
        response,
        json: {
          ...role,
          permissions: { ...role.permissions, REMOTE_AGENTS: { USE: true, CREATE: true } },
        },
      });
    });
    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    const data = await openSettingsPage(page, 'Data and privacy');
    await data.getByRole('button', { name: 'Agent API Keys' }).click();
    const dialog = page.getByRole('dialog', { name: 'Agent API Keys' });
    await expect(dialog).toBeVisible();

    const note =
      "API keys let external apps and tools run your agents through LibreChat's OpenAI-compatible API. Treat each one like a password: anyone who has it can act as you, so revoke any keys you no longer use.";
    await dialog.getByRole('button', { name: note }).hover();
    const card = page
      .locator('[data-radix-popper-content-wrapper] [data-side]')
      .filter({ hasText: note });
    await expect(card).toBeVisible();

    const medium = await probeStyle(page, 'border border-border-medium', 'border-top-color');
    const light = await probeStyle(page, 'border border-border-light', 'border-top-color');
    /** The two roles must paint differently, or this comparison could not tell them apart. */
    expect(medium).not.toBe(light);
    expect(await card.evaluate((element) => getComputedStyle(element).borderTopColor)).toBe(medium);
  });
});

test('a radio group draws its track in the card surface @scenario:radio-track-uses-the-card-surface', async ({
  page,
}) => {
  const form = await openAgentBuilder(page);
  const group = form.getByRole('radiogroup', { name: 'Instructions source' });
  await expect(group).toBeVisible();

  const card = await probeStyle(page, 'bg-surface-secondary', 'background-color');
  const previous = await probeStyle(page, 'bg-surface-tertiary', 'background-color');
  expect(card).not.toBe(previous);
  expect(await group.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(card);
});
