import { expect, test } from '@playwright/test';

/* TENANT-ONLY (components/Guide): the guide from the account menu, and a page opened over where the person is. */
test('the guide opens from the account menu and is searched', async ({ page }) => {
  await page.goto('/c/new');
  await page.getByTestId('nav-user').click();
  await page.getByTestId('nav-guide').click();
  await expect(page).toHaveURL(/\/guide$/);

  await page.getByRole('searchbox', { name: 'Search the guide' }).fill('password');
  await page.getByRole('button', { name: /^Browsers and passwords/ }).click();
  await expect(page.getByRole('heading', { name: 'Browsers and passwords' })).toBeVisible();
});

test('a "?" opens its page over the settings; Escape and back close it and nothing typed is lost', async ({
  page,
}) => {
  await page.goto('/settings?area=account');
  const search = page.getByRole('searchbox', { name: 'Search settings' });
  await search.fill('acc');
  const help = page.getByTestId('guide-help-account');
  const sheet = page.getByTestId('guide-sheet');

  await help.click();
  await expect(sheet.getByRole('heading', { name: 'Language, theme and sign-in' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(help).toBeFocused();

  await help.click();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/settings\?area=account$/);
  await expect(search).toHaveValue('acc');

  await help.click();
  await sheet.getByRole('button', { name: 'Open in the guide' }).click();
  await expect(page).toHaveURL(/\/guide\/use\/your-settings$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/settings\?area=account$/);
});
