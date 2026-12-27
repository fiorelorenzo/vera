import { expect, test, unroute } from './fixtures';
import { approvalDeclinedReason } from 'librechat-data-provider';
import type { Route } from '@playwright/test';
import type { ApprovalResumeResponse } from './approvals.helpers';
import {
  APPROVAL_ERROR,
  APPROVAL_EXPIRED,
  APPROVAL_QUESTION,
  BATCH_APPROVAL_PROMPT_MARKER,
  REWRITTEN_APPROVAL_PROMPT_MARKER,
  uniqueLabel,
  approvalDock,
  approvalYes,
  approvalNo,
  settle,
  isResumeRequest,
  clearApprovalInvocations,
  startApproval,
  submitAndCapture,
  createAndSelectApprovalAgent,
  expectApprovalInvocationCount,
  expectCompletedApprovalToolOutput,
  expectResumedTurnSaved,
} from './approvals.helpers';
import { NEW_CHAT_PATH, getAccessToken, messagesView, requestJson } from './helpers';
import { cleanupAgent } from './agents.helpers';

test.describe('tool approvals', () => {
  test('approves a paused tool with its original arguments', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label);

      const conversationId = new URL(page.url()).pathname.replace('/c/', '');
      const { body, response } = await submitAndCapture(page, approvalYes(page));
      expect(body.actionId).toBeTruthy();
      expect(body.agent_id).toBe(agentId);
      expect(body.conversationId).toBe(conversationId);
      expect(body.endpoint).toBe('agents');
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'approve',
          tool_call_id: toolCallId,
        }),
      ]);
      await expect(response.json() as Promise<ApprovalResumeResponse>).resolves.toEqual(
        expect.objectContaining({
          conversationId,
          status: 'resuming',
          streamId: conversationId,
        }),
      );

      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `E2E approval probe executed: ${originalValue}`,
      );
      await expect(
        messagesView(page).locator(`[data-tool-call-output-id="${toolCallId}"]`),
      ).toContainText('[Approved in chat]');
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('a no leaves the tool unexecuted', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label);

      const { body } = await submitAndCapture(page, approvalNo(page));
      expect(body.decisions).toEqual([{ decision: 'reject', tool_call_id: toolCallId }]);

      // The model reads that the person said no and it did not run.
      await expectCompletedApprovalToolOutput(page, toolCallId, 'You answered no to this action');
      await expect(
        messagesView(page).getByText(`E2E approval outcomes: Blocked: ${approvalDeclinedReason()}`),
      ).toBeVisible();
      await expectApprovalInvocationCount(originalValue, 0);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('reviews and approves the authoritative hook-rewritten arguments', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const rewrittenValue = `rewritten-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue, rewrittenValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const dock = await startApproval(page, label, REWRITTEN_APPROVAL_PROMPT_MARKER);
      await dock.getByTestId('yes-card-details-toggle').click();
      const call = dock.getByTestId('yes-card-call');
      await expect(call).toContainText(rewrittenValue);
      await expect(call).not.toContainText(originalValue);

      const { body } = await submitAndCapture(page, approvalYes(page));
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'approve',
          tool_call_id: toolCallId,
        }),
      ]);

      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `E2E approval probe executed: ${rewrittenValue}`,
      );
      await expectApprovalInvocationCount(rewrittenValue, 1);
      await expectApprovalInvocationCount(originalValue, 0);
    } finally {
      clearApprovalInvocations(originalValue, rewrittenValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('asks a batch one call at a time and sends the answers once, after a reload too', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const firstCallId = `call_e2e_approval_${label}_first`;
    const secondCallId = `call_e2e_approval_${label}_second`;
    const firstValue = `first-${label}`;
    const secondValue = `second-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(firstValue, secondValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label, BATCH_APPROVAL_PROMPT_MARKER);
      const conversationPath = new URL(page.url()).pathname;

      // Both pending calls are rebuilt from persisted state before any answer.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      const position = approvalDock(page).getByTestId('yes-card-position');
      await expect(position).toHaveText('1 of 2', { timeout: 30000 });
      await approvalYes(page).click();
      await expect(position).toHaveText('2 of 2');
      await settle(page);

      const { body } = await submitAndCapture(page, approvalNo(page));
      expect(body.decisions).toEqual([
        { decision: 'approve', tool_call_id: firstCallId },
        { decision: 'reject', tool_call_id: secondCallId },
      ]);

      await expectCompletedApprovalToolOutput(
        page,
        firstCallId,
        `E2E approval probe executed: ${firstValue}`,
      );
      await expectCompletedApprovalToolOutput(page, secondCallId, 'You answered no');
      await expectApprovalInvocationCount(firstValue, 1);
      await expectApprovalInvocationCount(secondValue, 0);
      await expect(approvalDock(page)).toHaveCount(0);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expectCompletedApprovalToolOutput(
        page,
        firstCallId,
        `E2E approval probe executed: ${firstValue}`,
      );
      await expectCompletedApprovalToolOutput(page, secondCallId, 'You answered no');
      await expectApprovalInvocationCount(firstValue, 1);
      await expectApprovalInvocationCount(secondValue, 0);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(firstValue, secondValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('rehydrates a paused approval and its completed result across reloads', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const executedText = `E2E approval probe executed: ${originalValue}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label);
      const conversationPath = new URL(page.url()).pathname;

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expect(approvalDock(page)).toContainText(APPROVAL_QUESTION, { timeout: 30000 });

      await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
      await expect(approvalDock(page)).toHaveCount(0);
      await page.goto(conversationPath, { waitUntil: 'domcontentloaded' });
      await expect(approvalDock(page)).toContainText(APPROVAL_QUESTION, { timeout: 30000 });

      await submitAndCapture(page, approvalYes(page));
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
      // The text on screen came from the stream, ahead of the save: reload once the row is final.
      await expectResumedTurnSaved(page, conversationPath.replace('/c/', ''), toolCallId);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('submits a rehydrated approval when the status omits the generation epoch @scenario:approval-submit-without-epoch', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const executedText = `E2E approval probe executed: ${originalValue}`;
    let agentId: string | undefined;
    let statusHandler: ((route: Route) => Promise<void>) | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label);
      const conversationPath = new URL(page.url()).pathname;

      /** The status snapshot is where a reloaded page learns the generation epoch;
       *  without it the rehydrated card has no epoch to send. */
      let strippedEpochs = 0;
      statusHandler = async (route) => {
        const response = await route.fetch();
        const status = (await response.json()) as Record<string, unknown>;
        if (status.createdAt != null) {
          strippedEpochs++;
        }
        delete status.createdAt;
        await route.fulfill({ response, json: status });
      };
      await page.route('**/api/agents/chat/status/**', statusHandler);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expect(approvalDock(page)).toContainText(APPROVAL_QUESTION, { timeout: 30000 });
      expect(strippedEpochs).toBeGreaterThan(0);

      const { body } = await submitAndCapture(page, approvalYes(page));
      expect(body.actionId).toBeTruthy();
      expect(body.conversationId).toBe(conversationPath.replace('/c/', ''));
      expect(body).not.toHaveProperty('generationCreatedAt');
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      if (statusHandler) {
        /* TENANT-ONLY: `unroute` under a status poll in flight answers it for the handler, whose own answer then fails the test. */
        await page.unrouteAll({ behavior: 'wait' });
      }
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('sends only one resume request for two synchronous submit clicks', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const executedText = `E2E approval probe executed: ${originalValue}`;
    let agentId: string | undefined;
    let releaseResume = () => undefined;
    let resumeHandler: ((route: Route) => Promise<void>) | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label);
      const submit = approvalYes(page);

      let resumeRequests = 0;
      const resumeGate = new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
      resumeHandler = async (route) => {
        resumeRequests++;
        if (resumeRequests === 1) {
          await resumeGate;
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'duplicate resume request' }),
        });
      };
      await page.route('**/api/agents/chat/resume', resumeHandler);

      await submit.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
      await page.waitForTimeout(250);
      expect(resumeRequests).toBe(1);
      await expect(approvalNo(page)).toBeDisabled();
      releaseResume();

      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      releaseResume();
      if (resumeHandler) {
        await unroute(page, '**/api/agents/chat/resume', resumeHandler);
      }
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('says a resume failed under the buttons and sends again on the next press', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    let agentId: string | undefined;
    let resumeHandler: ((route: Route) => Promise<void>) | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const dock = await startApproval(page, label);
      const submit = approvalYes(page);

      let resumeRequests = 0;
      resumeHandler = async (route) => {
        resumeRequests++;
        if (resumeRequests === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'temporary e2e failure' }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/agents/chat/resume', resumeHandler);

      await Promise.all([
        page.waitForResponse(
          (response) => isResumeRequest(response.request()) && response.status() === 500,
        ),
        submit.click(),
      ]);
      await expect(dock.getByText(APPROVAL_ERROR, { exact: true })).toBeVisible();
      await expect(submit).toBeEnabled();

      await Promise.all([
        page.waitForResponse(
          (response) => isResumeRequest(response.request()) && response.status() === 200,
        ),
        submit.click(),
      ]);
      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `E2E approval probe executed: ${originalValue}`,
      );
      await expectApprovalInvocationCount(originalValue, 1);
      expect(resumeRequests).toBe(2);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      if (resumeHandler) {
        await unroute(page, '**/api/agents/chat/resume', resumeHandler);
      }
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('locks the approval controls and explains an expired resume action', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const executedText = `E2E approval probe executed: ${originalValue}`;
    let agentId: string | undefined;
    let capturedResumeBody: Record<string, unknown> | undefined;
    let backendResolved = false;
    let routeInstalled = false;
    clearApprovalInvocations(originalValue);
    const resumeHandler = async (route: Route) => {
      capturedResumeBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'expired e2e action' }),
      });
    };

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const dock = await startApproval(page, label);
      const submit = approvalYes(page);
      await page.route('**/api/agents/chat/resume', resumeHandler);
      routeInstalled = true;

      await Promise.all([
        page.waitForResponse(
          (response) => isResumeRequest(response.request()) && response.status() === 409,
        ),
        submit.click(),
      ]);
      await expect(dock.getByText(APPROVAL_EXPIRED, { exact: true })).toBeVisible();
      await expect(approvalNo(page)).toBeDisabled();
      await expect(submit).toBeDisabled();
      expect(capturedResumeBody).toBeDefined();

      await unroute(page, '**/api/agents/chat/resume', resumeHandler);
      routeInstalled = false;
      const token = await getAccessToken(page);
      await requestJson(page, {
        path: '/api/agents/chat/resume',
        token,
        method: 'POST',
        body: capturedResumeBody,
      });
      backendResolved = true;
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalDock(page)).toHaveCount(0);
    } finally {
      if (routeInstalled) {
        await unroute(page, '**/api/agents/chat/resume', resumeHandler);
      }
      if (!backendResolved && capturedResumeBody) {
        const token = await getAccessToken(page);
        await requestJson(page, {
          path: '/api/agents/chat/resume',
          token,
          method: 'POST',
          body: capturedResumeBody,
        }).catch(() => undefined);
      }
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });
});
