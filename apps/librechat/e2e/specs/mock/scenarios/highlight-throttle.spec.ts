import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS } from 'librechat-data-provider';

import {
  CODE_API_BASE,
  enableCodeInterpreter,
  isAgentsStream,
  messagesView,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';

const stopButton = (page: Parameters<typeof sendMessage>[0]) =>
  page.getByRole('button', { name: 'Stop generating' });

const highlightedCode = (page: Parameters<typeof sendMessage>[0]) =>
  messagesView(page).locator('code.hljs.language-bash').last();

/** The card's disclosure, which `ProgressText` owns. It carries an
 *  `aria-expanded` state only once the card has input to show, and the code
 *  card has none until its arguments are complete. */
const codeDisclosure = (page: Parameters<typeof sendMessage>[0]) =>
  messagesView(page).locator('.progress-text-wrapper button[aria-expanded]').last();

/**
 * A run whose label starts with `hold-` carries a marker in its command, and
 * the fake code API keeps that call in flight until it is released
 * (`E2E_HOLD_EXEC` in `fake-code-server.js`). Left to itself a run lasts under
 * a second, and its card is rebuilt closed before a loaded runner has found it,
 * so a spec that reads the card while the run is live has to hold the run.
 */
function heldRun(request: APIRequestContext, name: string) {
  const label = `hold-${name}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
  return {
    prompt: `E2E_HIGHLIGHT_CODE:${label}`,
    release: () => request.post(`${CODE_API_BASE}/__debug/release/${label}`),
  };
}

async function openHighlightChat(page: Parameters<typeof sendMessage>[0]) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await enableCodeInterpreter(page);
}

/** Idempotent, because `autoExpandTools` opens the pane for an operator who
 *  turned it on; the default is off, so these runs do the opening themselves.
 *  So is the live run's fold: while a run is live its calls sit under one
 *  collapsed header that ticks through what it is doing (`ActivityPhaseGroup`),
 *  the card is not mounted until that header is opened, and a settled message
 *  has no such header. */
async function openCodePane(page: Parameters<typeof sendMessage>[0]) {
  const disclosure = codeDisclosure(page);
  const fold = messagesView(page)
    .getByTestId('activity-phase-card')
    .locator('button[aria-expanded]')
    .first();
  await expect(disclosure.or(fold).first()).toBeVisible({ timeout: 30000 });
  if (!(await disclosure.isVisible()) && (await fold.getAttribute('aria-expanded')) === 'false') {
    await fold.click();
  }
  await expect(disclosure).toBeVisible({ timeout: 30000 });
  if ((await disclosure.getAttribute('aria-expanded')) === 'false') {
    await disclosure.click();
  }
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
}

/**
 * Opens the card, then waits for tokens.
 *
 * A closed pane is passed no code at all, so it tokenizes nothing and renders
 * its raw text: opening the card is part of asserting anything about
 * highlighting, and a scenario that skipped it would wait out its timeout
 * against unhighlighted output no matter how the throttle behaved. The code
 * card is handed its command whole (it has no input until its arguments are
 * complete), so a live card and a rebuilt one are read the same way.
 */
async function expectHighlightedCode(
  page: Parameters<typeof sendMessage>[0],
  expectedText: string | RegExp = 'line-119-☃',
) {
  const code = highlightedCode(page);
  /** History can replace highlighted live code with a collapsed preview. Retry
   *  opening, full text and tokens together so the replacement also hydrates. */
  await expect(async () => {
    await openCodePane(page);
    await expect(code).toBeVisible();
    const snapshot = await code.evaluate((element) => ({
      text: element.textContent ?? '',
      tokens: element.querySelectorAll('span').length,
    }));
    expect(snapshot.text).toMatch(expectedText);
    expect(snapshot.tokens).toBeGreaterThan(0);
  }).toPass({ timeout: 30000 });
}

/** The cadence `e2e/config/librechat.e2e.yaml` sets, off the schema default. */
const CONFIGURED_THROTTLE_MS = 250;

test.describe('streamed code highlighting', () => {
  test('configured-highlight-cadence-reaches-client @scenario:configured-highlight-cadence-reaches-client', async ({
    page,
  }) => {
    expect(CONFIGURED_THROTTLE_MS).not.toBe(DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS);
    /** The signed-in payload: the pre-login one carries only the fields a login page needs. */
    const config = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/config' &&
        response.ok() &&
        Boolean(response.request().headers()['authorization']),
      { timeout: 30000 },
    );
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    const body = (await (await config).json()) as {
      interface?: { codeHighlightThrottleMs?: number };
    };
    expect(body.interface?.codeHighlightThrottleMs).toBe(CONFIGURED_THROTTLE_MS);
  });

  test('streamed-code-highlights-after-settle @scenario:streamed-code-highlights-after-settle', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    const run = heldRun(request, 'stream');
    try {
      await openHighlightChat(page);
      await sendMessage(page, run.prompt);

      await expect(stopButton(page)).toBeVisible({ timeout: 30000 });
      /** The call is in flight and held, so this card stays open for as long as the reads below take. */
      await expectHighlightedCode(page);
      /** The last line is tokenized: the throttle's last pass ran on the whole command. */
      await expect(
        highlightedCode(page).locator('span').filter({ hasText: 'line-119-☃' }).first(),
      ).toBeVisible();
      expect((await run.release()).ok()).toBeTruthy();

      await expect(stopButton(page)).toBeHidden({ timeout: 120000 });
      /** Persisting the streamed message rebuilds the card, and a rebuilt card
       *  starts closed, so the settled value is asserted through the same
       *  open-then-wait path instead of against the streaming card's tokens. */
      await expectHighlightedCode(page);
    } finally {
      /** A held call must not outlive a test that failed before it released it. */
      await run.release();
    }
  });

  test('interrupted-code-highlights-after-cancel @scenario:interrupted-code-highlights-after-cancel', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    const run = heldRun(request, 'cancel');
    try {
      await openHighlightChat(page);
      await sendMessage(page, run.prompt);

      await expect(stopButton(page)).toBeVisible({ timeout: 30000 });
      /** Open the card while the call is in flight, but stop the run before
       *  waiting on any token: waiting for a highlight first would only read a
       *  card that the stop is about to rebuild. */
      await openCodePane(page);
      await stopButton(page).click();
      await expect(stopButton(page)).toBeHidden({ timeout: 30000 });
      /** Cancellation persists the partial message, which rebuilds the card the
       *  same way a completed run does. */
      await expectHighlightedCode(page, /line-\d+-☃/);
    } finally {
      await run.release();
    }
  });

  test('regenerated-code-highlights-latest-branch @scenario:regenerated-code-highlights-latest-branch', async ({
    page,
  }) => {
    test.setTimeout(180000);
    await openHighlightChat(page);
    await sendMessage(page, 'E2E_HIGHLIGHT_CODE:regenerate');
    await expect(stopButton(page)).toBeHidden({ timeout: 120000 });
    await expectHighlightedCode(page);

    const assistant = messagesView(page).locator('.message-render').last();
    await assistant.hover();
    const regenerate = assistant.getByRole('button', { name: 'Regenerate', exact: true }).last();
    await expect(regenerate).toBeVisible({ timeout: 30000 });
    await Promise.all([
      page.waitForResponse(isAgentsStream, { timeout: 30000 }),
      regenerate.click(),
    ]);
    await expect(stopButton(page)).toBeHidden({ timeout: 120000 });
    await expectHighlightedCode(page);
  });

  test('restored-history-code-remains-highlighted @scenario:restored-history-code-remains-highlighted', async ({
    page,
  }) => {
    test.setTimeout(180000);
    await openHighlightChat(page);
    await sendMessage(page, 'E2E_HIGHLIGHT_CODE:history');
    await expect(stopButton(page)).toBeHidden({ timeout: 120000 });
    await expectHighlightedCode(page);
    const conversationUrl = page.url();

    await page.reload({ timeout: 10000 });
    await expect(page).toHaveURL(conversationUrl);
    await expectHighlightedCode(page);
  });
});
