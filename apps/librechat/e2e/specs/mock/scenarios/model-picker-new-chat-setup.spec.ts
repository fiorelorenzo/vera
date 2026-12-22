import { expect, test } from '@playwright/test';
import {
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  modelSelectorTrigger,
  selectMockEndpoint,
} from '../helpers';

/**
 * A new chat is set up by the page once the account's role has arrived (`ChatRoute`): it starts
 * the chat on the tenant's start voice and moves focus to the composer. The picker is drawn
 * before that, and a pick made in the gap was thrown away with the menu it came from (a click
 * that fell in it waited out a whole test timeout on an option that had gone, PR #478,
 * `hover-buttons`). Nothing can be picked until the chat exists, so there is nothing to lose.
 */
test.describe('model picker while a new chat is set up', () => {
  test('stays shut until the chat is set up, then picks and keeps the pick @scenario:model-picker-waits-for-the-new-chat', async ({
    page,
  }) => {
    const roles = Promise.withResolvers<void>();
    await page.route('**/api/roles/**', async (route) => {
      await roles.promise;
      await route.continue();
    });
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    /* Until the role is in, the whole app is behind its loading screen (LOR-1623): there is no picker to press. */
    const trigger = modelSelectorTrigger(page);
    await expect(page.getByTestId('boot-screen')).toBeVisible();
    await expect(trigger).toHaveCount(0);

    roles.resolve();
    await expect(trigger).toBeEnabled();
    await expect(trigger).not.toHaveText('Select a model');
    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  });
});
