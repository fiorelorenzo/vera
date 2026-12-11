import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH, replyPrompt, selectModelSpec } from './helpers';

/** Spec with five `conversation_starters` in e2e/config/librechat.e2e.yaml. */
const STARTER_SPEC_LABEL = 'E2E Starters';
const STARTER_PROMPTS = [
  replyPrompt('starter'),
  'Plan my week',
  'Third starter prompt',
  'Fourth starter prompt',
  'Fifth starter beyond the cap',
];

/**
 * The head no longer reads a spec's, an agent's or an assistant's `conversation_starters`: the pills under the
 * greeting are the person's quick prompts (LOR-762), which a tenant turns on with `features.quickPrompts` and which
 * this profile leaves off. A spec that still carries starters must draw none of them, and must draw no row of its own.
 */
test.describe('model spec conversation starters', () => {
  test('a spec that defines starters draws none of them on the landing', async ({ page }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectModelSpec(page, STARTER_SPEC_LABEL);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();

    for (const text of STARTER_PROMPTS) {
      await expect(page.getByRole('button', { name: text })).toHaveCount(0);
    }
  });
});
