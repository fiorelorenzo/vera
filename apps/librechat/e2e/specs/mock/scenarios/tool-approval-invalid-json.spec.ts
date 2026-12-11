import { expect, test } from '@playwright/test';
import { cleanupAgent } from '../agents.helpers';
import { APPROVAL_PROMPT_MARKER, createAndSelectApprovalAgent } from '../approvals.helpers';
import { sendMessage } from '../helpers';

/** The agent is the chat's voice from the start; the builder, which the mobile layout keeps in its drawer, is not needed, and the mobile project runs it at desktop size. */
test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

test('an invalid edit is announced and drawn destructive @scenario:tool-approval-invalid-json-is-announced', async ({
  page,
}) => {
  test.setTimeout(120000);
  const label = `${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
  let agentId: string | undefined;

  try {
    agentId = await createAndSelectApprovalAgent(page);
    const response = await sendMessage(page, `${APPROVAL_PROMPT_MARKER}${label}`);
    expect(response.ok()).toBeTruthy();
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    /** The head decides in the composer's review: the thread's card under the call is the record
     *  only while the review is open and is held while it is collapsed, so the edit happens in the
     *  panel. */
    const panel = page.locator('#pending-tool-approval-panel');
    await expect(panel).toBeVisible({ timeout: 30000 });

    await panel.getByRole('button', { name: 'Edit' }).click();
    const editor = panel.getByRole('textbox', { name: 'Edit' });
    await expect(editor).toHaveValue(new RegExp(`original-${label}`));

    const destructiveBorder = () =>
      editor.evaluate((node) => {
        const probe = document.createElement('div');
        probe.style.borderStyle = 'solid';
        probe.style.borderColor = 'rgb(var(--border-destructive))';
        document.body.appendChild(probe);
        const role = getComputedStyle(probe).borderTopColor;
        probe.remove();
        return { field: getComputedStyle(node).borderTopColor, role };
      });

    await editor.fill('{');
    await expect(editor).toHaveAttribute('aria-invalid', 'true');
    await expect(editor).toHaveAccessibleDescription(/Invalid JSON/);
    const invalid = await destructiveBorder();
    expect(invalid.field).toBe(invalid.role);

    await editor.fill(JSON.stringify({ value: `edited-${label}` }));
    await expect(editor).toHaveAttribute('aria-invalid', 'false');
    await expect(editor).not.toHaveAccessibleDescription(/Invalid JSON/);
    const valid = await destructiveBorder();
    expect(valid.field).not.toBe(valid.role);
  } finally {
    await cleanupAgent(page, agentId);
  }
});
