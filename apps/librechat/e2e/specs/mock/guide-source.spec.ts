import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  replyText,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

/* TENANT-ONLY (components/Guide): an answer that read a page of the guide shows it as a row, which opens the page. */

/** The finished answer as a model that read the guide leaves it: the mock model reads no skill, so its turn is given the call. */
async function answeredFromGuide(page: Page, label: string) {
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await sendMessageAndWaitForCompletion(page, replyPrompt(label));
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible();
  await page.route(/\/api\/messages\/[^/?]+(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const messages = (await response.json()) as Array<Record<string, unknown>>;
    for (const message of messages.filter((each) => each.isCreatedByUser === false)) {
      message.content = [
        {
          type: 'tool_call',
          tool_call: {
            id: 'call_guide',
            name: 'read_file',
            args: JSON.stringify({ path: 'skills/how-vera-works/references/en-memory.md' }),
            output: 'File: skills/how-vera-works/references/en-memory.md\n\n1 | # Memory',
            progress: 1,
            type: 'tool_call',
          },
        },
        { type: 'text', text: 'Press Memory in the side bar. From the guide page "Memory".' },
      ];
      message.text = '';
    }
    await route.fulfill({ response, json: messages });
  });
  await page.reload();
}

test('the page an answer read opens beside the chat', async ({ page }) => {
  await answeredFromGuide(page, `guide-desk-${Date.now()}`);
  const row = page.getByTestId('guide-source');
  await expect(row).toContainText('Memory');
  await row.click();

  const panel = page.getByTestId('right-panel-column');
  await expect(panel.getByRole('heading', { name: 'Memory', exact: true })).toBeVisible();
  await expect(page.getByTestId('text-input')).toBeEditable();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toBeHidden();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the page an answer read takes the whole screen, and back closes it', async ({ page }) => {
    await answeredFromGuide(page, `guide-phone-${Date.now()}`);
    await page.getByTestId('guide-source').click();

    const sheet = page.getByTestId('guide-sheet');
    await expect(sheet.getByRole('heading', { name: 'Memory', exact: true })).toBeVisible();
    await expect.poll(async () => Math.round((await sheet.boundingBox())!.height)).toBe(844);
    await page.goBack();
    await expect(sheet).toBeHidden();
    await expect(page.getByTestId('guide-source')).toBeVisible();
  });
});
