import { expect, test } from '@playwright/test';
import { chooseSettingsSection, NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

/**
 * Escape in the Settings page closes an open dropdown list and leaves Settings where it was; the
 * page is not a dialog (LOR-1026), so a second press has nothing left to close and the page stays.
 */
test('Escape in a Settings dropdown closes the list and leaves the page @scenario:settings-dropdown-escape', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  /** Mobile keeps the account menu in the drawer. */
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();

  const device = await chooseSettingsSection(page, 'This device');
  const clock = device.getByRole('combobox', { name: /clock/i }).first();
  await device.getByRole('tab', { name: /general/i }).click();
  await expect(clock).toBeVisible();

  await clock.click();
  const listbox = page.locator('[role="listbox"]:not([hidden])');
  await expect(listbox).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(listbox).toBeHidden();
  await expect(clock).toBeVisible();
  await expect(clock).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(clock).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible();
});
