import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  APPROVAL_QUESTION,
  APPROVAL_PROMPT_MARKER,
  uniqueLabel,
  approvalDock,
  approvalYes,
  submitAndCapture,
  clearApprovalInvocations,
  createAndSelectApprovalAgent,
  expectApprovalInvocationCount,
} from '../approvals.helpers';
import { messagesView, replyPrompt, replyText, sendMessage } from '../helpers';
import { cleanupAgent, closeMobileDrawer } from '../agents.helpers';

async function startWithApprovalAgent(page: Page): Promise<string> {
  const agentId = await createAndSelectApprovalAgent(page);
  await closeMobileDrawer(page);
  return agentId;
}

async function answerAndComplete(page: Page, value: string) {
  await submitAndCapture(page, approvalYes(page));
  await expect(
    messagesView(page)
      .getByText(/^E2E approval outcomes:/)
      .last(),
  ).toBeVisible({ timeout: 30000 });
  await expectApprovalInvocationCount(value, 1);
  await expect(approvalDock(page)).toHaveCount(0);
}

test.describe('composer tool approval review', () => {
  test('@scenario:composer-review-opens-when-a-new-chat-pauses-for-approval', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const value = `original-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(value);

    try {
      agentId = await startWithApprovalAgent(page);
      const response = await sendMessage(page, `${APPROVAL_PROMPT_MARKER}${label}`);
      expect(response.ok()).toBeTruthy();
      await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

      await expect(approvalDock(page)).toContainText(APPROVAL_QUESTION, { timeout: 30000 });
      await answerAndComplete(page, value);
    } finally {
      clearApprovalInvocations(value);
      await cleanupAgent(page, agentId);
    }
  });

  test('@scenario:composer-review-opens-when-a-follow-up-turn-pauses-for-approval', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const value = `original-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(value);

    try {
      agentId = await startWithApprovalAgent(page);
      await sendMessage(page, replyPrompt(label));
      await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });
      await expect(messagesView(page).getByText(replyText(label))).toBeVisible({
        timeout: 30000,
      });
      const conversationPath = new URL(page.url()).pathname;
      await expect(approvalDock(page)).toHaveCount(0);

      const response = await sendMessage(page, `${APPROVAL_PROMPT_MARKER}${label}`);
      expect(response.ok()).toBeTruthy();
      await expect(approvalDock(page)).toBeVisible({ timeout: 30000 });
      expect(new URL(page.url()).pathname).toBe(conversationPath);

      await expect(approvalDock(page)).toContainText(APPROVAL_QUESTION, { timeout: 30000 });
      await answerAndComplete(page, value);
    } finally {
      clearApprovalInvocations(value);
      await cleanupAgent(page, agentId);
    }
  });
});
