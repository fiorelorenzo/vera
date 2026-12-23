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
  uploadViaLegacyOption,
} from './helpers';

/** An invented table longer than the text a turn carries (1,000,000 characters). */
const rows = Array.from({ length: 60_000 }, (_, index) => `${index},homebase item ${index},1`);
const fixture = {
  name: 'large-table.csv',
  mimeType: 'text/csv',
  content: ['id,name,amount', ...rows].join('\n'),
};
const note = 'Only the start is in chat';

test.describe('a file whose text is longer than a turn carries', () => {
  test('is sent, answered from its first rows and said so on its chip, and the chat goes on', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const uploaded = await uploadViaLegacyOption(page, 'Upload as Text', fixture);
    expect(uploaded.ok()).toBeTruthy();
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

    await expect(messagesView(page).getByText(note)).toBeVisible();

    await page.reload({ timeout: 10000 });
    await expect(messagesView(page).getByText(note)).toBeVisible();
  });
});
