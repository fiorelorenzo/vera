import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_REPLY_TEXT, messagesView, sendMessageAndWaitForCompletion } from './helpers';

/**
 * LOR-1050: a person stops a coding agent from the panel. The mock server has no dispatch layer, so the spec says there is one
 * (`dispatchEnabled` in the startup config) and answers the head's own tenant routes from a small fake, exactly as the head would:
 * the list of the conversation's agents, the agent's transcript, and the three actions. What is under test is the browser: the row of
 * named controls, the call it makes for that run, what the row says while the agent ends its turn, and the panel following the run to Stopped.
 */
const RUN = 'task-e2e0001';
const SUBJECT = 'Fix the flaky retry test';

const summary = (conversationId: string, state: 'running' | 'failed', exitCode: number | null) => ({
  identifier: RUN,
  kind: 'task',
  repo: 'example/app',
  subject: SUBJECT,
  worktree: '/tmp/none',
  branch: 'fix/retry',
  state,
  waitingOn: null,
  notes: [],
  startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  finishedAt: state === 'running' ? null : new Date().toISOString(),
  exitCode,
  conversationId,
  report: null,
  usage: null,
  liveUsage: null,
  seenAt: null,
  dismissedAt: null,
  artifacts: [],
  pullRequest: null,
});

async function fakeDispatch(page: Page, conversationId: string) {
  const calls = { stop: 0, message: [] as string[] };
  let state: 'running' | 'stopped' = 'running';
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  // The page asked whether this installation has agents at all.
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, dispatchEnabled: true } });
  });
  await page.route('**/api/tenant/runs?*', (route) =>
    route.fulfill(
      json([
        state === 'running'
          ? summary(conversationId, 'running', null)
          : summary(conversationId, 'failed', 130),
      ]),
    ),
  );
  await page.route('**/api/tenant/runs/counts', (route) => route.fulfill(json([])));
  await page.route(`**/api/tenant/runs/${RUN}/events*`, (route) =>
    route.fulfill(
      json({
        ok: true,
        identifier: RUN,
        state,
        finished: state !== 'running',
        events: [
          {
            seq: 1,
            at: new Date().toISOString(),
            type: 'message',
            text: 'Reading the retry test.',
          },
        ],
        nextCursor: 1,
        more: false,
      }),
    ),
  );
  await page.route(`**/api/tenant/runs/${RUN}/stream`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': connected\n\n' }),
  );
  await page.route(`**/api/tenant/runs/${RUN}/stop`, (route) => {
    calls.stop += 1;
    state = 'stopped';
    return route.fulfill(json({ ok: true, identifier: RUN, changed: true }));
  });
  await page.route(`**/api/tenant/runs/${RUN}/message`, (route) => {
    const sent: { text: string } = route.request().postDataJSON();
    calls.message.push(sent.text);
    return route.fulfill(json({ ok: true, identifier: RUN, id: 'n1', repeated: false }));
  });
  await page.route(`**/api/tenant/runs/${RUN}/seen`, (route) =>
    route.fulfill(json({ ok: true, changed: true })),
  );
  return calls;
}

test.describe('the agent panel’s controls', () => {
  test('stops a running assignment from the panel and follows it to Stopped', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 10000 });
    await sendMessageAndWaitForCompletion(page, 'hello');
    await expect(messagesView(page).getByText(MOCK_REPLY_TEXT).first()).toBeVisible();
    const conversationId = /\/c\/([0-9a-f-]{36})/.exec(page.url())?.[1];
    expect(conversationId, 'the first message saved a conversation').toBeTruthy();

    const calls = await fakeDispatch(page, conversationId as string);
    // A push opens the conversation on the agent: `?task=<run>`.
    await page.goto(`/c/${conversationId}?task=${RUN}`);

    const controls = page.getByTestId('run-controls');
    await expect(controls).toBeVisible({ timeout: 20000 });
    await expect(controls.getByRole('button', { name: 'Write to the agent' })).toBeEnabled();
    await expect(controls.getByRole('button', { name: 'Try again' })).toHaveCount(0);

    await controls.getByRole('button', { name: 'Stop the assignment' }).click();

    await expect.poll(() => calls.stop).toBe(1);
    // The agent needs a few seconds to end its turn: the row says so until the run's own state changes.
    await expect(page.getByTestId('agent-state-pill')).toHaveText('Stopped', { timeout: 20000 });
    // A stopped assignment offers a new try (LOR-1145): the controls stay, with Try again and nothing to stop or write to.
    await expect(controls.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(controls.getByRole('button', { name: 'Stop the assignment' })).toHaveCount(0);
    await expect(controls.getByRole('button', { name: 'Write to the agent' })).toHaveCount(0);
    await expect(page.getByTestId('run-outcome-state')).toHaveText('Stopped');
    expect(calls.stop, 'one tap made one call').toBe(1);
  });

  test('writes a note to a running assignment through the one-line field', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 10000 });
    await sendMessageAndWaitForCompletion(page, 'hello');
    const conversationId = /\/c\/([0-9a-f-]{36})/.exec(page.url())?.[1];
    expect(conversationId).toBeTruthy();
    const calls = await fakeDispatch(page, conversationId as string);
    await page.goto(`/c/${conversationId}?task=${RUN}`);

    const controls = page.getByTestId('run-controls');
    await controls.getByRole('button', { name: 'Write to the agent' }).click();
    const field = controls.getByRole('textbox', { name: 'Your note to the agent' });
    await field.fill('Keep the timeout at 30 seconds');
    await field.press('Enter');

    await expect.poll(() => calls.message).toEqual(['Keep the timeout at 30 seconds']);
    await expect(controls.getByText('Sent to the agent')).toBeVisible();
  });
});
