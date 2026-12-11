import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  MOCK_REPLY_TEXT,
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  replyText,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

/**
 * A person who never chose how Enter behaves during an answer gets the queue (LOR-1028): the primary action reads
 * "Send after this response", Enter waits as a chip with Edit and Cancel, and nothing enters the live answer. The
 * steering specs set the other preference on purpose; this one runs on the untouched default.
 */
const uniqueLabel = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

const messageInput = (page: Page) => page.getByRole('textbox', { name: 'Message input' });

test.describe('the default action during an answer', () => {
  test('Enter queues the message, which sends once the answer is done', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel('queue-default');
    const queueText = `Queued by default ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const setup = await sendMessage(page, replyPrompt(`${label}-setup`));
    expect(setup.ok()).toBeTruthy();
    await expect(messagesView(page).getByText(replyText(`${label}-setup`))).toBeVisible({
      timeout: 30000,
    });
    await expect(page).toHaveURL(/\/c\/[0-9a-fA-F-]{36}$/, { timeout: 15000 });

    const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
    expect(run.ok()).toBeTruthy();

    await messageInput(page).fill(queueText);
    const send = page.getByTestId('during-run-send-button');
    await expect(send).toHaveAttribute('data-during-run-action', 'queue');
    await expect(send).toHaveAccessibleName('Send after this response');
    await messageInput(page).press('Enter');

    const row = page.getByTestId('queued-message-row').filter({ hasText: queueText });
    await expect(row).toBeVisible({ timeout: 10000 });
    await expect(row.getByRole('button', { name: 'Edit message' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Cancel queued message' })).toBeVisible();
    await expect(page.getByTestId('in-flight-steer')).toHaveCount(0);

    await expect(row).toHaveCount(0, { timeout: 60000 });
    const turns = messagesView(page).locator('.message-render');
    await expect(turns).toHaveCount(6, { timeout: 30000 });
    await expect(turns.nth(4)).toContainText(queueText);
    await expect(turns.nth(5)).toContainText(MOCK_REPLY_TEXT, { timeout: 30000 });
  });
});
