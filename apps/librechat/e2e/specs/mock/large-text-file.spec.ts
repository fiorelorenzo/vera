import { expect, test } from '@playwright/test';
import {
  isAgentsStream,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  replyText,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

/** An invented table longer than the text a turn carries (1,000,000 characters). */
const rows = Array.from({ length: 60_000 }, (_, index) => `${index},homebase item ${index},1`);
const fixture = {
  name: 'large-table.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(['id,name,amount', ...rows].join('\n')),
};
const note = 'Only the start is in chat';

test.describe('a file whose text is longer than a turn carries', () => {
  test('is sent, answered from its first rows and said so on its chip, and the chat goes on', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    await page.getByRole('button', { name: 'Attach and tools' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload as Text', exact: true }).click();
    const uploaded = page.waitForResponse(
      (response) => response.url().includes('/api/files') && response.request().method() === 'POST',
      { timeout: 30000 },
    );
    await (await chooser).setFiles(fixture);
    expect((await uploaded).ok()).toBeTruthy();
    await expect(
      page.getByTestId('composer-tray').getByRole('button', { name: fixture.name, exact: true }),
    ).toBeVisible();

    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('E2E_ASSERT_FILE_HEAD:59000');
    await expect(page.getByTestId('send-button')).toBeEnabled();
    const [response] = await Promise.all([
      page.waitForResponse(isAgentsStream, { timeout: 30000 }),
      page.getByTestId('send-button').click(),
    ]);
    expect(response.ok()).toBeTruthy();
    await expect(messagesView(page).getByText('E2E file head assertion passed')).toBeVisible();

    await sendMessageAndWaitForCompletion(page, replyPrompt('after-the-table'));
    await expect(messagesView(page).getByText(replyText('after-the-table'))).toBeVisible();

    await page.reload({ timeout: 10000 });
    await expect(messagesView(page).getByText(note)).toBeVisible();
  });
});
