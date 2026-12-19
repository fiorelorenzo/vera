import { expect, test, unroute } from './fixtures';
import { approvalDeclinedReason } from 'librechat-data-provider';
import type { Route } from '@playwright/test';
import type { ApprovalResumeResponse } from './approvals.helpers';
import {
  APPROVAL_ERROR,
  APPROVAL_REASON,
  APPROVAL_EXPIRED,
  BATCH_APPROVAL_PROMPT_MARKER,
  REWRITTEN_APPROVAL_PROMPT_MARKER,
  RESTRICTED_APPROVAL_PROMPT_MARKER,
  uniqueLabel,
  approvalCards,
  approvalChip,
  threadApprovalCards,
  threadApprovalCard,
  panelCard,
  continueButton,
  isResumeRequest,
  composerApprovalPanel,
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
      const panel = await startApproval(page, label);

      await expect(panel.getByRole('button', { name: 'Approve' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Reject' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Edit' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Respond' })).toBeVisible();

      // The thread's card is the record while the panel is open: no decision, no submit.
      const record = threadApprovalCard(page, toolCallId);
      await expect(record).toBeVisible();
      await expect(record.getByRole('button')).toHaveCount(0);

      const submit = continueButton(panel);
      await expect(submit).toHaveCount(0);
      await panel.getByRole('button', { name: 'Approve' }).click();
      await expect(submit).toBeEnabled();

      const conversationId = new URL(page.url()).pathname.replace('/c/', '');
      const { body, response } = await submitAndCapture(page, submit);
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
      await expect(approvalCards(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('rejects with an optional reason without executing the tool', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const reason = `do not run ${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const panel = await startApproval(page, label);
      const submit = continueButton(panel);

      await panel.getByRole('button', { name: 'Reject' }).click();
      await panel.getByRole('textbox', { name: 'Reject' }).fill(`  ${reason}  `);
      await expect(submit).toBeEnabled();

      const { body } = await submitAndCapture(page, submit);
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'reject',
          reason,
          tool_call_id: toolCallId,
        }),
      ]);

      // The card tells the person what they answered; the model reads that the person said no and it did
      // not run, with the typed note after it.
      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `You answered no to this action in the chat and added: "${reason}". It did not run.`,
      );
      await expect(
        messagesView(page).getByText(
          `E2E approval outcomes: Blocked: ${approvalDeclinedReason(reason)}`,
        ),
      ).toBeVisible();
      await expectApprovalInvocationCount(originalValue, 0);
      await expect(approvalCards(page)).toHaveCount(0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('requires edited arguments to be a JSON object and executes only the edit', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const editedValue = `edited-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue, editedValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const panel = await startApproval(page, label);
      const submit = continueButton(panel);

      await panel.getByRole('button', { name: 'Edit' }).click();
      const editor = panel.getByRole('textbox', { name: 'Edit' });
      await expect(editor).toHaveValue(new RegExp(`original-${label}`));

      for (const invalid of ['{', 'null', '[]', '"text"']) {
        await editor.fill(invalid);
        await expect(panel.getByText('Invalid JSON')).toBeVisible();
        await expect(submit).toHaveCount(0);
      }

      await editor.fill(JSON.stringify({ value: editedValue }));
      await expect(panel.getByText('Invalid JSON')).toHaveCount(0);
      await expect(submit).toBeEnabled();

      const { body } = await submitAndCapture(page, submit);
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'edit',
          editedArguments: { value: editedValue },
          tool_call_id: toolCallId,
        }),
      ]);

      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `E2E approval probe executed: ${editedValue}`,
      );
      await expectApprovalInvocationCount(editedValue, 1);
      await expectApprovalInvocationCount(originalValue, 0);
    } finally {
      clearApprovalInvocations(originalValue, editedValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('requires a nonblank substitute response and skips tool execution', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const responseText = `manual result ${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const panel = await startApproval(page, label);
      const submit = continueButton(panel);

      await panel.getByRole('button', { name: 'Respond' }).click();
      const responseInput = panel.getByRole('textbox', { name: 'Respond' });
      await responseInput.fill('   ');
      await expect(submit).toHaveCount(0);
      await responseInput.fill(`  ${responseText}  `);
      await expect(submit).toBeEnabled();

      const { body } = await submitAndCapture(page, submit);
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'respond',
          responseText,
          tool_call_id: toolCallId,
        }),
      ]);

      await expectCompletedApprovalToolOutput(page, toolCallId, responseText);
      await expectApprovalInvocationCount(originalValue, 0);
    } finally {
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('honors a hook-restricted decision set', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const panel = await startApproval(
        page,
        label,
        RESTRICTED_APPROVAL_PROMPT_MARKER,
        APPROVAL_REASON,
      );

      await expect(panel.getByRole('button', { name: 'Approve' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Reject' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Edit' })).toHaveCount(0);
      await expect(panel.getByRole('button', { name: 'Respond' })).toHaveCount(0);

      const submit = continueButton(panel);
      await panel.getByRole('button', { name: 'Approve' }).click();
      const { body } = await submitAndCapture(page, submit);
      expect(body.decisions).toEqual([
        expect.objectContaining({
          decision: 'approve',
          tool_call_id: toolCallId,
        }),
      ]);
      await expectCompletedApprovalToolOutput(
        page,
        toolCallId,
        `E2E approval probe executed: ${originalValue}`,
      );
      await expectApprovalInvocationCount(originalValue, 1);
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
      const panel = await startApproval(
        page,
        label,
        REWRITTEN_APPROVAL_PROMPT_MARKER,
        APPROVAL_REASON,
      );

      await panel.getByRole('button', { name: 'Edit' }).click();
      const editor = panel.getByRole('textbox', { name: 'Edit' });
      await expect(editor).toHaveValue(new RegExp(`rewritten-${label}`));
      await expect(editor).not.toHaveValue(new RegExp(`original-${label}`));

      await panel.getByRole('button', { name: 'Edit' }).click();
      const submit = continueButton(panel);
      await panel.getByRole('button', { name: 'Approve' }).click();
      const { body } = await submitAndCapture(page, submit);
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

  test('submits a mixed batch once and preserves decisions through collapse', async ({ page }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const firstCallId = `call_e2e_approval_${label}_first`;
    const secondCallId = `call_e2e_approval_${label}_second`;
    const firstValue = `first-${label}`;
    const secondValue = `second-${label}`;
    const responseText = `manual batch result ${label}`;
    let agentId: string | undefined;
    clearApprovalInvocations(firstValue, secondValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      await startApproval(page, label, BATCH_APPROVAL_PROMPT_MARKER);
      const conversationPath = new URL(page.url()).pathname;
      await expect(threadApprovalCards(page)).toHaveCount(2);

      // Reconstruct both pending calls from persisted state before making any
      // decisions, not just the simpler one-call resume path.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      const panel = composerApprovalPanel(page);
      await expect(panel).toBeVisible({ timeout: 30000 });
      await expect(panel.getByTestId('tool-approval')).toHaveCount(2);

      const firstCard = panelCard(panel, firstCallId);
      const secondCard = panelCard(panel, secondCallId);
      const submit = continueButton(panel);

      await secondCard.getByRole('button', { name: 'Respond' }).click();
      await secondCard.getByRole('textbox', { name: 'Respond' }).fill(responseText);
      // One call is still undecided, so the composer has nothing to confirm yet.
      await expect(submit).toHaveCount(0);
      await firstCard.getByRole('button', { name: 'Approve' }).click();
      await expect(submit).toBeEnabled();

      // Collapsing the review holds the thread's cards (they do not show what will run) and keeps
      // every decision, also through the thread folding and unfolding its group of calls; opening the
      // review again from the chip brings the same decisions back.
      await panel.getByRole('button', { name: 'Collapse', exact: true }).click();
      await expect(composerApprovalPanel(page)).toHaveCount(0);
      await expect(approvalChip(page)).toHaveAttribute('aria-expanded', 'false');
      const heldFirst = threadApprovalCard(page, firstCallId);
      await expect(heldFirst.getByRole('button', { name: 'Approve' })).toBeDisabled();
      await expect(heldFirst.getByTestId('tool-approval-review-first')).toBeVisible();
      await expect(messagesView(page).getByRole('button', { name: /^Submit/ })).toBeDisabled();

      const groupToggle = messagesView(page).getByRole('button', {
        name: /^Running 2 actions/,
      });
      await groupToggle.click();
      await expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
      await groupToggle.click();
      await expect(groupToggle).toHaveAttribute('aria-expanded', 'true');
      await approvalChip(page).click();
      await expect(panel).toBeVisible();

      await expect(firstCard.getByRole('button', { name: 'Approve' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(secondCard.getByRole('button', { name: 'Respond' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(secondCard.getByRole('textbox', { name: 'Respond' })).toHaveValue(responseText);
      await expect(submit).toBeEnabled();

      const { body } = await submitAndCapture(page, submit);
      expect(body.decisions).toHaveLength(2);
      expect(body.decisions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            decision: 'approve',
            tool_call_id: firstCallId,
          }),
          expect.objectContaining({
            decision: 'respond',
            responseText,
            tool_call_id: secondCallId,
          }),
        ]),
      );

      await expectCompletedApprovalToolOutput(
        page,
        firstCallId,
        `E2E approval probe executed: ${firstValue}`,
      );
      await expectCompletedApprovalToolOutput(page, secondCallId, responseText);
      await expectApprovalInvocationCount(firstValue, 1);
      await expectApprovalInvocationCount(secondValue, 0);
      await expect(approvalCards(page)).toHaveCount(0);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expectCompletedApprovalToolOutput(
        page,
        firstCallId,
        `E2E approval probe executed: ${firstValue}`,
      );
      await expectCompletedApprovalToolOutput(page, secondCallId, responseText);
      await expectApprovalInvocationCount(firstValue, 1);
      await expectApprovalInvocationCount(secondValue, 0);
      await expect(approvalCards(page)).toHaveCount(0);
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
      const rehydrated = composerApprovalPanel(page);
      await expect(rehydrated).toBeVisible({ timeout: 30000 });
      await expect(rehydrated).toContainText(APPROVAL_REASON);
      await expect(threadApprovalCard(page, toolCallId)).toBeVisible();

      await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
      await expect(approvalCards(page)).toHaveCount(0);
      await page.goto(conversationPath, { waitUntil: 'domcontentloaded' });
      const navigated = composerApprovalPanel(page);
      await expect(navigated).toBeVisible({ timeout: 30000 });
      await expect(navigated).toContainText(APPROVAL_REASON);

      await navigated.getByRole('button', { name: 'Approve' }).click();
      await submitAndCapture(page, continueButton(navigated));
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalCards(page)).toHaveCount(0);
      // The text on screen came from the stream, ahead of the save: reload once the row is final.
      await expectResumedTurnSaved(page, conversationPath.replace('/c/', ''), toolCallId);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => new URL(page.url()).pathname).toBe(conversationPath);
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalCards(page)).toHaveCount(0);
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
      const panel = composerApprovalPanel(page);
      await expect(panel).toBeVisible({ timeout: 30000 });
      await expect(panelCard(panel, toolCallId)).toBeVisible();
      expect(strippedEpochs).toBeGreaterThan(0);

      await panel.getByRole('button', { name: 'Approve' }).click();
      const { body } = await submitAndCapture(page, continueButton(panel));
      expect(body.actionId).toBeTruthy();
      expect(body.conversationId).toBe(conversationPath.replace('/c/', ''));
      expect(body).not.toHaveProperty('generationCreatedAt');
      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalCards(page)).toHaveCount(0);
    } finally {
      if (statusHandler) {
        await page.unroute('**/api/agents/chat/status/**', statusHandler);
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
      const panel = await startApproval(page, label);
      const submit = continueButton(panel);
      await panel.getByRole('button', { name: 'Approve' }).click();
      await expect(submit).toBeEnabled();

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
      await expect(continueButton(panel)).toHaveText(/Submitting/);
      await expect(continueButton(panel)).toBeDisabled();
      await expect(panel.getByRole('button', { name: 'Approve' })).toBeDisabled();
      releaseResume();

      await expectCompletedApprovalToolOutput(page, toolCallId, executedText);
      await expectApprovalInvocationCount(originalValue, 1);
      await expect(approvalCards(page)).toHaveCount(0);
    } finally {
      releaseResume();
      if (resumeHandler) {
        await unroute(page, '**/api/agents/chat/resume', resumeHandler);
      }
      clearApprovalInvocations(originalValue);
      await cleanupAgent(page, agentId);
    }
  });

  test('preserves a decision after a transient resume error and retries successfully', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const label = uniqueLabel();
    const toolCallId = `call_e2e_approval_${label}`;
    const originalValue = `original-${label}`;
    const responseText = `retry response ${label}`;
    let agentId: string | undefined;
    let resumeHandler: ((route: Route) => Promise<void>) | undefined;
    clearApprovalInvocations(originalValue);

    try {
      agentId = await createAndSelectApprovalAgent(page);
      const panel = await startApproval(page, label);
      const submit = continueButton(panel);
      await panel.getByRole('button', { name: 'Respond' }).click();
      const responseInput = panel.getByRole('textbox', { name: 'Respond' });
      await responseInput.fill(responseText);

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
      await expect(panel.getByText(APPROVAL_ERROR, { exact: true })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Respond' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(responseInput).toHaveValue(responseText);
      await expect(submit).toBeEnabled();

      await Promise.all([
        page.waitForResponse(
          (response) => isResumeRequest(response.request()) && response.status() === 200,
        ),
        submit.click(),
      ]);
      await expectCompletedApprovalToolOutput(page, toolCallId, responseText);
      await expectApprovalInvocationCount(originalValue, 0);
      expect(resumeRequests).toBe(2);
      await expect(approvalCards(page)).toHaveCount(0);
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
      const panel = await startApproval(page, label);
      const approve = panel.getByRole('button', { name: 'Approve' });
      const submit = continueButton(panel);
      await approve.click();
      await page.route('**/api/agents/chat/resume', resumeHandler);
      routeInstalled = true;

      await Promise.all([
        page.waitForResponse(
          (response) => isResumeRequest(response.request()) && response.status() === 409,
        ),
        submit.click(),
      ]);
      await expect(panel.getByText(APPROVAL_EXPIRED, { exact: true })).toBeVisible();
      await expect(approve).toHaveAttribute('aria-pressed', 'true');
      await expect(approve).toBeDisabled();
      await expect(panel.getByRole('button', { name: 'Reject' })).toBeDisabled();
      await expect(panel.getByRole('button', { name: 'Edit' })).toBeDisabled();
      await expect(panel.getByRole('button', { name: 'Respond' })).toBeDisabled();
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
      await expect(approvalCards(page)).toHaveCount(0);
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
