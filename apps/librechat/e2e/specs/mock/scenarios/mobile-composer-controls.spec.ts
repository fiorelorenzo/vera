import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import en from '../../../../client/src/locales/en/translation.json';
import it from '../../../../client/src/locales/it/translation.json';
import type { AgentDetail } from '../agents.helpers';
import { cleanupAgent, selectAgentVoice, uniqueAgentName } from '../agents.helpers';
import { APPROVAL_TOOL_ID, createApprovalAgent } from '../approvals.helpers';
import {
  MOCK_ENDPOINTS,
  fetchJson,
  getAccessToken,
  messagesView,
  replyPrompt,
  replyText,
  requestJson,
} from '../helpers';

/**
 * Every control of the composer's action row stays whole, apart from its neighbours and as easy to tap on a phone,
 * in each state the row can be in. The head, the runs, the pauses and the queue are the real ones; what a mock head
 * cannot say (the models a person may pick, their plan's windows, a call a browser profile waits on, a code
 * environment) is answered by `page.route`.
 */

const WIDTHS = [390, 360, 320];
const HEIGHT = 844;
/** What is left of the same phone with its keyboard up. */
const KEYBOARD_HEIGHT = 420;
const LOCALES = [
  { lang: 'en-US', copy: en },
  { lang: 'it-IT', copy: it },
];
const MODEL = 'Claude Opus 5.6';
const SHORT_MODEL = 'Opus 5.6';
const CODE_ENVIRONMENT = 'e2e-phone-environment';

test.use({ viewport: { width: 390, height: HEIGHT }, hasTouch: true, isMobile: true });

type Copy = typeof en;
type Json = Record<string, unknown>;

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

async function patched(route: Route, patch: (body: Json) => void) {
  const response = await route.fetch();
  const body = (await response.json()) as Json;
  patch(body);
  await json(route, body);
}

/** The person's models, their plan close to its weekly limit, and what the conversation cost. */
async function mockPlan(page: Page) {
  await page.route('**/api/config', (route) =>
    patched(route, (body) => {
      body.modelChoices = [
        {
          id: 'claude-e2e#account',
          providerId: 'claude-e2e',
          accountId: 'account',
          label: 'Personal',
          kind: 'subscription',
          service: 'claude',
          models: [
            {
              id: MOCK_ENDPOINTS[0].model,
              label: MODEL,
              ref: `claude-e2e/${MOCK_ENDPOINTS[0].model}#account`,
              endpoint: MOCK_ENDPOINTS[0].label,
            },
          ],
        },
      ];
    }),
  );
  await page.route('**/api/tenant/accounts/next**', (route) =>
    json(route, {
      accountId: 'account',
      accountLabel: 'Personal',
      windows: [
        { id: 'seven_day', utilization: 0.97, resetsAt: null },
        { id: 'five_hour', utilization: 0.4, resetsAt: null },
      ],
    }),
  );
  await page.route('**/api/tenant/usage/windows**', (route) =>
    json(route, { at: null, alerts: [0.8, 0.95], scope: 'own', readings: [] }),
  );
  await page.route('**/api/tenant/usage/conversation/**', (route) =>
    json(route, {
      currency: 'USD',
      costUsd: 12.34,
      subscriptionCostUsd: 12.34,
      billableCostUsd: 0,
      subscription: true,
      rows: 1,
    }),
  );
}

async function createAgent(page: Page): Promise<AgentDetail> {
  /* The approval agent, which also asks questions. */
  const approval = await createApprovalAgent(page);
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentDetail>(page, {
    path: `/api/agents/${approval.id}`,
    token,
    method: 'PATCH',
    body: {
      name: uniqueAgentName('E2E Phone Composer Agent'),
      tools: ['sys__server__sys_mcp_e2e-memory', APPROVAL_TOOL_ID, 'ask_user_question'],
    },
  });
  await selectAgentVoice(page, agent.name ?? '');
  return agent;
}

/** A new chat with the agent, in `lang`. */
async function openChat(page: Page, agent: AgentDetail, lang: string) {
  await page.addInitScript((value) => localStorage.setItem('lang', JSON.stringify(value)), lang);
  await page.goto(`/c/new?endpoint=agents&agent_id=${agent.id}`, { timeout: 15000 });
  await expect(page.getByTestId('model-chip-button')).toBeVisible({ timeout: 30000 });
}

async function send(page: Page, text: string) {
  await page.getByTestId('text-input').fill(text);
  await expect(page.getByTestId('send-button')).toBeEnabled({ timeout: 30000 });
  await page.getByTestId('send-button').click();
}

/** A finished first turn, so the chat has an id, a context and a cost. */
async function reply(page: Page, label: string) {
  await send(page, replyPrompt(label));
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('token-usage')).toBeVisible();
}

/** What is wrong with the composer as drawn: a control outside it, on top of another, cut or too small to tap. */
function findings(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>('[data-testid="composer-surface"]')!;
    const actionRow = surface.lastElementChild!;
    const shown = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return (
        !element.closest('[inert], [aria-hidden="true"]') &&
        element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        rect.width > 1 &&
        rect.height > 1
      );
    };
    const nameOf = (element: Element) =>
      element.getAttribute('aria-label') ||
      element.getAttribute('data-testid') ||
      element.textContent ||
      element.outerHTML.slice(0, 80);
    const controls = [
      ...surface.closest('form')!.querySelectorAll('button, [role="button"]'),
    ].filter(shown);
    const found: string[] = [];
    controls.forEach((control, index) => {
      const name = nameOf(control);
      const rect = control.getBoundingClientRect();
      const bounds = surface.contains(control)
        ? surface.getBoundingClientRect()
        : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
      if (
        rect.left < bounds.left - 0.5 ||
        rect.right > bounds.right + 0.5 ||
        rect.top < bounds.top - 0.5 ||
        rect.bottom > bounds.bottom + 0.5
      ) {
        found.push(`"${name}" leaves the composer`);
      }
      for (const other of controls.slice(index + 1)) {
        /* An attached file's tile is one button with its actions drawn over it, on purpose. */
        const tray = control.closest('[data-testid="composer-tray"]');
        if (control.contains(other) || other.contains(control) || tray?.contains(other)) {
          continue;
        }
        const next = other.getBoundingClientRect();
        const width = Math.min(rect.right, next.right) - Math.max(rect.left, next.left);
        const height = Math.min(rect.bottom, next.bottom) - Math.max(rect.top, next.top);
        if (width > 0.5 && height > 0.5) {
          found.push(`"${name}" overlaps "${nameOf(other)}"`);
        }
      }
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const points = [
        [x, y],
        [rect.left + 3, y],
        [rect.right - 3, y],
        [x, rect.top + 3],
        [x, rect.bottom - 3],
      ];
      /* A disabled button takes no pointer, so a press on it lands on the box around it. */
      const inert = getComputedStyle(control).pointerEvents === 'none';
      const covered = points
        .map(([px, py]) => document.elementFromPoint(px, py))
        .find((hit) => hit != null && !control.contains(hit) && !(inert && hit.contains(control)));
      if (covered != null) {
        found.push(`"${name}" is covered by "${nameOf(covered.closest('button') ?? covered)}"`);
      }
      const words = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      for (let node = words.nextNode(); node != null; node = words.nextNode()) {
        const holder = node.parentElement!;
        /* A part one pixel wide is there for a screen reader alone; a hidden one sizes its neighbours. */
        if (
          !node.textContent?.trim() ||
          holder.clientWidth === 1 ||
          !holder.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        ) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect();
        /* Its words stay inside the control, and inside every box on the way that clips. */
        for (let box: Element | null = holder; box != null; box = box.parentElement) {
          if (box !== control && getComputedStyle(box).overflowX === 'visible') {
            continue;
          }
          const bounds = box.getBoundingClientRect();
          if (
            text.left < bounds.left - 1 ||
            text.right > bounds.right + 1 ||
            text.top < bounds.top - 1 ||
            text.bottom > bounds.bottom + 1
          ) {
            found.push(`"${name}" cuts "${node.textContent}"`);
            break;
          }
          if (box === control) {
            break;
          }
        }
      }
      /* The sizes the row's controls had before: a chip is 28px high, a button 32px or more. */
      if (actionRow.contains(control) && (rect.width < 28 || rect.height < 28)) {
        found.push(`"${name}" is ${rect.width}x${rect.height}, too small to tap`);
      }
    });
    return found;
  });
}

/** The composer at each phone width: nothing wrong with it, and the microphone and Send still in it. */
async function expectWhole(page: Page, state: string, copy: Copy, height = HEIGHT) {
  const composer = page.getByTestId('composer-surface');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height });
    const where = `${state} at ${width}px`;
    await expect
      .soft(composer.locator('svg.lucide-mic, svg.lucide-square').first(), where)
      .toBeVisible();
    await expect
      .soft(
        composer
          .locator('[data-testid="send-button"], [data-testid="during-run-send-button"]')
          .or(composer.getByTestId('stop-generation-button'))
          .or(composer.getByRole('button', { name: copy.com_nav_send_message }))
          .first(),
        where,
      )
      .toBeVisible();
    await expect.soft.poll(() => findings(page), { message: where, timeout: 3000 }).toEqual([]);
  }
  await page.setViewportSize({ width: 390, height: HEIGHT });
}

/** The waiting request says what it is in words on screen, not to a screen reader alone. */
async function expectWords(page: Page, testId: string, words: string) {
  const label = page.getByTestId(testId).getByText(words, { exact: true });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    await expect.soft
      .poll(() => label.evaluate((element) => element.clientWidth), {
        message: `${words} at ${width}px`,
        timeout: 3000,
      })
      .toBeGreaterThan(1);
  }
  await page.setViewportSize({ width: 390, height: HEIGHT });
}

/**
 * The chat paused on `requests`, as a reload finds it: the calls in the response and the pause in the run's state.
 * A browser profile's calls are the browser card's, so the composer only says it waits.
 */
async function pauseOn(page: Page, requests: Array<{ id: string; name: string }>) {
  await expect(page).toHaveURL(/\/c\/(?!new)/);
  const conversationId = new URL(page.url()).pathname.split('/').pop()!;
  const token = await getAccessToken(page);
  const messages = await fetchJson<Array<{ messageId: string; isCreatedByUser: boolean }>>(
    page,
    `/api/messages/${conversationId}`,
    token,
  );
  const parentMessageId = messages.filter((message) => !message.isCreatedByUser).pop()!.messageId;
  const userMessageId = `${conversationId}-paused`;
  const responseMessageId = `${userMessageId}_`;
  const calls = requests.map(({ id, name }) => ({ id, name, args: '{}', type: 'tool_call' }));
  const resumeState = {
    conversationId,
    responseMessageId,
    userMessage: {
      messageId: userMessageId,
      parentMessageId,
      conversationId,
      text: 'Open the page',
    },
    runSteps: [
      {
        id: 'step_phone',
        runId: responseMessageId,
        type: 'tool_calls',
        index: 0,
        stepDetails: { type: 'tool_calls', tool_calls: calls },
      },
    ],
    aggregatedContent: calls.map((call) => ({
      type: 'tool_call',
      tool_call: { ...call, progress: 0.1 },
    })),
    pendingAction: {
      actionId: 'action_phone',
      streamId: conversationId,
      conversationId,
      runId: responseMessageId,
      responseMessageId,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      payload: {
        type: 'tool_approval',
        action_requests: requests.map(({ id, name }) => ({
          tool_call_id: id,
          name,
          arguments: {},
        })),
        review_configs: requests.map(({ id, name }) => ({
          tool_call_id: id,
          action_name: name,
          allowed_decisions: ['approve', 'reject'],
        })),
      },
    },
  };
  await page.route(`**/api/agents/chat/status/${conversationId}**`, (route) =>
    json(route, {
      active: true,
      streamId: conversationId,
      status: 'requires_action',
      createdAt: Date.now(),
      aggregatedContent: resumeState.aggregatedContent,
      resumeState,
    }),
  );
  await page.route(`**/api/agents/chat/stream/${conversationId}**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `event: message\ndata: ${JSON.stringify({ sync: true, resumeState, pendingEvents: [] })}\n\n`,
    }),
  );
  await page.reload({ timeout: 15000 });
}

/** An attached code environment the open chat works in, so the row carries the approval mode too. */
async function mockCodeEnvironment(page: Page, agentId: string) {
  await expect(page).toHaveURL(/\/c\/(?!new)/);
  const conversationId = new URL(page.url()).pathname.split('/').pop()!;
  await page.route(`**/api/convos/${conversationId}`, (route) =>
    patched(route, (body) => {
      body.codeEnvironmentMode = 'attached';
      body.codeWorkspaces = [{ environmentId: CODE_ENVIRONMENT, workspaceId: 'primary' }];
    }),
  );
  await page.route('**/api/code-environments', (route) =>
    json(route, { environments: [], controlPlanes: [] }),
  );
  await page.route(`**/api/code-environments/${CODE_ENVIRONMENT}/status`, (route) =>
    json(route, {
      environmentId: CODE_ENVIRONMENT,
      status: 'ready',
      statefulWorkspace: true,
      operations: ['read_file'],
      workspaces: [{ id: 'primary', name: 'primary', instructions: [] }],
    }),
  );
  const environment = {
    id: CODE_ENVIRONMENT,
    name: 'Workstation',
    type: 'attached',
    default: true,
    configSchema: {
      permissions: {
        fileWrite: { allowed: ['ask', 'allow'], default: 'ask' },
        commandExecution: { allowed: ['ask', 'allow'], default: 'ask' },
      },
    },
    settings: {},
  };
  await page.route('**/api/endpoints', (route) =>
    patched(route, (body) => {
      const agents = body.agents as Json & { capabilities?: string[] };
      agents.capabilities = [
        ...(agents.capabilities ?? []),
        'execute_code',
        'stateful_code_sessions',
      ];
      agents.statefulCodeSessions = {
        allowedEnvironments: ['attached'],
        environments: [environment],
        approvalsEnabled: true,
        approvalModes: ['ask', 'acceptEdits', 'fullAccess'],
        allowEnvironmentSelection: false,
      };
    }),
  );
  await page.route(new RegExp(`/api/agents/${agentId}(/expanded)?(\\?.*)?$`), (route) =>
    patched(route, (body) => {
      body.tools = [...((body.tools as string[] | undefined) ?? []), 'execute_code'];
      body.stateful_code_sessions = true;
      body.code_environment_id = CODE_ENVIRONMENT;
    }),
  );
}

for (const { lang, copy } of LOCALES) {
  test.describe(`phone composer in ${lang}`, () => {
    let agent: AgentDetail | undefined;

    test.beforeEach(async ({ page }) => {
      test.setTimeout(120000);
      await mockPlan(page);
      agent = await createAgent(page);
    });

    test.afterEach(async ({ page }) => {
      await cleanupAgent(page, agent?.id);
    });

    test(`${lang}: idle, keyboard open, files attached and dictation @scenario:phone-composer-controls-stay-whole`, async ({
      page,
    }) => {
      /* A recogniser that listens and hears nothing: headless Chrome has no speech service. */
      await page.addInitScript(() => {
        class Recognition {
          onend?: () => void;
          start() {}
          stop() {
            setTimeout(() => this.onend?.(), 0);
          }
          abort() {
            this.stop();
          }
        }
        Object.assign(window, {
          SpeechRecognition: Recognition,
          webkitSpeechRecognition: Recognition,
        });
        localStorage.setItem('engineSTT', JSON.stringify('browser'));
      });
      await openChat(page, agent!, lang);
      const chip = page.getByTestId('model-chip-button');
      await expect(chip).toHaveAttribute('aria-label', new RegExp(MODEL.replace('.', '\\.')));
      await expect.soft(chip.getByText(SHORT_MODEL, { exact: true })).toBeVisible();
      await expectWhole(page, 'a new chat', copy);

      await reply(page, `phone-idle-${lang}`);
      await expectWhole(page, 'a plan near its limit', copy);

      await page.getByTestId('text-input').focus();
      await expectWhole(page, 'the keyboard open', copy, KEYBOARD_HEIGHT);

      await page.getByTestId('text-input').evaluate((element) => {
        const data = new DataTransfer();
        data.setData('text/plain', 'a long pasted line that becomes a file\n'.repeat(120));
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
      });
      await expect(page.getByTestId('composer-tray')).toBeVisible();
      await expectWhole(page, 'files attached', copy);

      await page.getByRole('button', { name: copy.com_ui_use_micrphone }).click();
      await expect(page.getByRole('button', { name: copy.com_ui_stop, exact: true })).toBeVisible();
      await expectWhole(page, 'dictation', copy);
    });

    test(`${lang}: an approval waiting, then several at once`, async ({ page }) => {
      await openChat(page, agent!, lang);
      await send(page, `E2E_TOOL_APPROVAL:phone-${lang}-${Date.now()}`);
      const toggle = page.getByTestId('pending-tool-approval-button');
      await expect(toggle).toBeVisible({ timeout: 30000 });
      await expectWhole(page, 'an approval in review', copy);
      await toggle.press('Enter');
      await expect(page.locator('#pending-tool-approval-panel')).toHaveCount(0);
      await expectWhole(page, 'an approval waiting', copy);
      await expectWords(page, 'pending-tool-approval-button', copy.com_ui_review_action);

      await openChat(page, agent!, lang);
      await send(page, `E2E_TOOL_APPROVAL_BATCH:phone-${lang}-${Date.now()}`);
      await expect(toggle).toBeVisible({ timeout: 30000 });
      await toggle.press('Enter');
      await expectWhole(page, 'several approvals waiting', copy);
      await expectWords(
        page,
        'pending-tool-approval-button',
        copy.com_ui_review_actions.replace('{{0}}', '2'),
      );
    });

    test(`${lang}: a call in the browser panel, and one beside the approval mode`, async ({
      page,
    }) => {
      await openChat(page, agent!, lang);
      await reply(page, `phone-browser-${lang}`);
      await pauseOn(page, [{ id: 'call_phone_browser', name: 'click_mcp_browser' }]);
      const notice = page.getByTestId('pending-browser-approval-notice');
      await expect(notice).toBeVisible({ timeout: 30000 });
      await expectWhole(page, 'a call waiting in the browser', copy);
      await expectWords(
        page,
        'pending-browser-approval-notice',
        copy.com_ui_browser_card_composer_waiting,
      );

      await openChat(page, agent!, lang);
      await reply(page, `phone-mode-${lang}`);
      await mockCodeEnvironment(page, agent!.id);
      await pauseOn(page, [{ id: 'call_phone_write', name: APPROVAL_TOOL_ID }]);
      await expect(page.getByTestId('code-approval-mode')).toBeVisible({ timeout: 30000 });
      const toggle = page.getByTestId('pending-tool-approval-button');
      await expect(toggle).toBeVisible({ timeout: 30000 });
      await toggle.press('Enter');
      await expectWhole(page, 'an approval beside the approval mode', copy);
      await expectWords(page, 'pending-tool-approval-button', copy.com_ui_review_action);
    });

    test(`${lang}: a question with options`, async ({ page }) => {
      await openChat(page, agent!, lang);
      await send(page, `E2E_ASK_USER_QUESTION:phone-${lang}`);
      await expect(page.getByText('Staging', { exact: true }).first()).toBeVisible({
        timeout: 30000,
      });
      await expectWhole(page, 'a question with options', copy);
    });

    test(`${lang}: an answer streaming and a message queued`, async ({ page }) => {
      await openChat(page, agent!, lang);
      await reply(page, `phone-run-${lang}`);
      await send(page, `E2E_RESUME_ICON_REPLY:phone-${lang}`);
      await expect(page.getByTestId('stop-generation-button')).toBeVisible({ timeout: 30000 });
      await expectWhole(page, 'an answer streaming', copy);

      const input = page.getByTestId('text-input');
      await input.fill('Then this');
      await expect(page.getByTestId('during-run-send-button')).toBeVisible();
      await expectWhole(page, 'a draft over a streaming answer', copy);

      await page.getByTestId('during-run-send-button').click();
      await expect(page.getByTestId('queued-message-row')).toBeVisible();
      await input.fill('And this');
      await expectWhole(page, 'a queued message', copy);
    });
  });
}
