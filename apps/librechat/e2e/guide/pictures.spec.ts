import path from 'path';
import sharp from 'sharp';
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { MOCK_ENDPOINTS, getAccessToken, requestJson } from '../specs/mock/helpers';

const OUT = path.resolve(__dirname, '../../../../docs/use/img');
const PHONE = { width: 390, height: 844 };
/** A phone held long enough for a whole approval panel, its buttons included. */
const TALL_PHONE = { width: 390, height: 1100 };
const DESKTOP = { width: 1440, height: 900 };
const NOW = new Date();

const LANGUAGES = [
  {
    code: 'en',
    locale: 'en-US',
    voice: 'Home',
    other: 'Work',
    start: 'Getting started',
    reach: 'Notifications and app',
    ask: 'Tell Sam and Kim that Tuesday works for me',
    mails: [
      { to: 'sam@example.com', subject: 'Tuesday', body: 'Hi Sam,\nTuesday works for me.\nAlex' },
      { to: 'kim@example.com', subject: 'Tuesday', body: 'Hi Kim,\nsee you on Tuesday.\nAlex' },
    ],
    remove: 'Delete the Trip ideas page',
    question: {
      ask: 'Delete the page "Trip ideas" for good?',
      line: 'Its answers go with it. This cannot be undone.',
      yes: 'Delete page',
      done: 'Deleted the page "Trip ideas"',
      facts: [],
    },
    files: ['Packing list.md', 'Trip budget.csv', 'Poster.png'],
  },
  {
    code: 'it',
    locale: 'it-IT',
    voice: 'Casa',
    other: 'Lavoro',
    start: 'Per iniziare',
    reach: 'Notifiche e app',
    ask: 'Di a Sam e a Kim che martedì va bene',
    mails: [
      { to: 'sam@example.com', subject: 'Martedì', body: 'Ciao Sam,\nmartedì va bene.\nAlex' },
      { to: 'kim@example.com', subject: 'Martedì', body: 'Ciao Kim,\nci vediamo martedì.\nAlex' },
    ],
    remove: 'Cancella la pagina Idee viaggio',
    question: {
      ask: 'Cancello per sempre la pagina "Idee viaggio"?',
      line: 'Spariscono anche le risposte date. Non si può annullare.',
      yes: 'Cancella la pagina',
      done: 'Cancellata la pagina "Idee viaggio"',
      facts: [],
    },
    files: ['Lista valigia.md', 'Spese del viaggio.csv', 'Locandina.png'],
  },
] as const;

type Json = Record<string, unknown>;

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

/** A chat paused on these calls, as the head answers a page that loads it: the calls are invented, the drawing is the product's. */
async function paused(
  page: Page,
  voiceName: string,
  ask: string,
  calls: Array<{ id: string; name: string; args: Json; message?: Json }>,
  extra: Json = {},
) {
  await page.setViewportSize(TALL_PHONE);
  await page.goto('/c/new');
  await chatWith(page, voiceName);
  await page.getByTestId('text-input').fill(ask);
  await page.getByTestId('send-button').click();
  await expect(page).toHaveURL(/\/c\/(?!new)/);
  await expect(page.getByTestId('send-button')).toBeVisible({ timeout: 30_000 });

  const id = new URL(page.url()).pathname.split('/').pop() as string;
  const token = await getAccessToken(page);
  const [asked] = await requestJson<Array<Json & { messageId: string }>>(page, {
    path: `/api/messages/${id}`,
    token,
    method: 'GET',
  });
  const parts = calls.map(({ args, ...call }) => ({
    ...call,
    args: JSON.stringify(args),
    type: 'tool_call',
  }));
  const response = `${asked.messageId}_`;
  /** Only the request: the mock model's own reply to it is no part of the picture. */
  await page.route(`**/api/messages/${id}**`, (route) => json(route, [asked]));
  const resumeState = {
    conversationId: id,
    responseMessageId: response,
    userMessage: asked,
    runSteps: [
      {
        id: 'step_guide',
        runId: response,
        type: 'tool_calls',
        index: 0,
        stepDetails: { type: 'tool_calls', tool_calls: parts },
      },
    ],
    aggregatedContent: parts.map((call) => ({
      type: 'tool_call',
      tool_call: { ...call, progress: 0.1 },
    })),
    pendingAction: {
      actionId: 'action_guide',
      streamId: id,
      conversationId: id,
      runId: response,
      responseMessageId: response,
      createdAt: NOW.getTime(),
      expiresAt: NOW.getTime() + 3_600_000,
      ...extra,
      payload: {
        type: 'tool_approval',
        action_requests: calls.map((call) => ({
          tool_call_id: call.id,
          name: call.name,
          arguments: call.args,
          ...(call.message && { message: call.message }),
        })),
        review_configs: calls.map((call) => ({
          tool_call_id: call.id,
          action_name: call.name,
          allowed_decisions: ['approve', 'edit', 'reject', 'respond'],
        })),
      },
    },
  };
  await page.route(`**/api/agents/chat/status/${id}**`, (route) =>
    json(route, {
      active: true,
      streamId: id,
      status: 'requires_action',
      createdAt: NOW.getTime(),
      aggregatedContent: resumeState.aggregatedContent,
      resumeState,
    }),
  );
  await page.route(`**/api/agents/chat/stream/${id}**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `event: message\ndata: ${JSON.stringify({ sync: true, resumeState, pendingEvents: [] })}\n\n`,
    }),
  );
  await page.reload();
}

/** Palette PNG: a screen of text and flat colour keeps its sharpness at a fraction of the size. */
async function shoot(page: Page, name: string, code: string) {
  await page.evaluate(() => document.fonts.ready);
  const picture = await page.screenshot({ animations: 'disabled', caret: 'hide' });
  await sharp(picture)
    .png({ palette: true, colours: 128, effort: 10, compressionLevel: 9 })
    .toFile(path.join(OUT, `${name}.${code}.png`));
}

async function voice(page: Page, name: string): Promise<string> {
  const token = await getAccessToken(page);
  const agents = await requestJson<{ data: Array<{ id: string; name: string }> }>(page, {
    path: '/api/agents?limit=100',
    token,
    method: 'GET',
  });
  const found = agents.data.find((agent) => agent.name === name);
  if (found) {
    return found.id;
  }
  const made = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      instructions: 'Answer briefly.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  return made.id;
}

/** A new chat on a voice, as the head starts one. */
async function chatWith(page: Page, name: string) {
  const id = await voice(page, name);
  await page.goto(`/c/new?endpoint=agents&agent_id=${encodeURIComponent(id)}`);
  await expect(page.getByTestId('text-input')).toBeVisible();
  await expect(page.getByTestId('model-selector-button')).toContainText(name);
  await page.mouse.move(0, 0);
}

for (const language of LANGUAGES) {
  test.describe(language.code, () => {
    test.use({ locale: language.locale, colorScheme: 'light' });

    test.beforeEach(async ({ page }) => {
      await page.addInitScript((lang) => {
        localStorage.setItem('color-theme', 'light');
        localStorage.setItem('lang', JSON.stringify(lang));
        localStorage.setItem('navVisible', 'true');
      }, language.locale);
    });

    test('the start of a new chat', async ({ page, context }) => {
      await context.grantPermissions(['notifications']);
      await page.setViewportSize(DESKTOP);
      /** A person who has not chatted yet, whatever an earlier test of this run left behind. */
      await page.route(/\/api\/convos(\?.*)?$/, (route) =>
        json(route, { conversations: [], nextCursor: null }),
      );
      await page.goto('/c/new');
      await voice(page, language.other);
      await chatWith(page, language.voice);
      await expect(page.getByText(language.start).first()).toBeVisible();
      await shoot(page, 'new-chat', language.code);
    });

    test('notifications on a phone', async ({ page }) => {
      await page.setViewportSize(PHONE);
      await page.goto('/settings?area=account');
      await expect(page.getByText(language.reach, { exact: true }).first()).toBeVisible();
      await page.mouse.move(0, 0);
      await shoot(page, 'phone', language.code);
    });

    test('messages waiting to be sent', async ({ page }) => {
      const calls = language.mails.map((mail, index) => ({
        id: `call_guide_${index}`,
        name: 'send_gmail_message_mcp_Gmail',
        args: { ...mail },
        message: {
          channel: 'gmail',
          label: 'Gmail',
          fields: { to: ['to'], subject: 'subject', text: 'body' },
          editable: ['subject', 'body'],
        },
      }));
      await paused(page, language.voice, language.ask, calls);
      await expect(page.getByText(language.mails[1].to).first()).toBeVisible({ timeout: 30_000 });
      await shoot(page, 'messages', language.code);
    });

    test('a call waiting for a yes', async ({ page }) => {
      const calls = [{ id: 'call_guide', name: 'close_artifact', args: { slug: 'trip-ideas' } }];
      await paused(page, language.voice, language.remove, calls, {
        questions: { call_guide: language.question },
      });
      await expect(page.getByText(language.question.ask)).toBeVisible({ timeout: 30_000 });
      await shoot(page, 'approval', language.code);
    });

    test('the files page', async ({ page }) => {
      await page.setViewportSize(DESKTOP);
      await page.route('**/api/config', async (route) => {
        const answer = await route.fetch();
        await json(route, { ...((await answer.json()) as Json), workspaceFilesEnabled: true });
      });
      await page.route('**/api/workspace/**', (route) => {
        const url = new URL(route.request().url());
        const folder = url.searchParams.get('path') ?? '';
        const at = NOW.toISOString();
        if (url.pathname.endsWith('/trash')) {
          return json(route, { items: [] });
        }
        const entries =
          folder === ''
            ? [language.voice, language.other].map((name) => ({
                name,
                type: 'folder',
                size: 0,
                modifiedAt: at,
              }))
            : language.files.map((name, index) => ({
                name,
                type: 'file',
                size: 1200 * (index + 1) ** 3,
                modifiedAt: at,
              }));
        return json(route, { path: folder, entries, truncated: false });
      });
      await page.goto(`/files/${language.voice}`);
      await expect(page.getByText(language.files[0]).first()).toBeVisible();
      await page.mouse.move(0, 0);
      await shoot(page, 'files', language.code);
    });
  });
}
