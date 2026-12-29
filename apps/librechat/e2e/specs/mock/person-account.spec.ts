/**
 * TENANT-ONLY: somebody who is only in a team (`PERSON`) walks their app (`docs/develop/head/new-chat.md`, "Somebody who is only
 * in a team"). Every request the app makes is on the head's list for them (`middleware/personRoutes.js`) and nothing the head
 * answers fails, and nothing on screen names a voice or a model of the installation. The mock head mounts no Settings, workspace, memory or
 * skills service, so what those answer is answered here; the list is checked for those addresses too.
 */
import type { APIRequestContext, Page } from '@playwright/test';
import type { User } from '../../types';
import { PERSON_ROUTES } from '../../../api/server/middleware/personRoutes';
import { createTeamsDouble } from '../../../client/test/teamsDouble';
import cleanupUser from '../../setup/cleanupUser';
import { expect, test } from './fixtures';
import { stampSeeded, withMongo } from './db';

const user: User = {
  email: 'person-account@example.com',
  name: 'Nora Bassi',
  password: 'securepassword789',
};

/** Words only the installation has: the mock head's own providers, voices and pages. */
const INSTALLATION = /Mock Provider|mock-model|LibreChat|Marketplace|\bvoice\b|\bvoci\b/i;

const CONVERSATION = '6b1f5a52-9a57-4a53-8a0c-0d5d0f4f7a11';
const TEAM = '000000000000000000000000';

const allowed = (method: string, path: string): boolean => {
  const verb = method === 'HEAD' ? 'GET' : method;
  const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return (PERSON_ROUTES as [string, string][]).some(
    ([listed, pattern]) =>
      (listed === '*' || listed === verb) &&
      new RegExp(`^${pattern.replace(/:\w+/g, '[^/]+')}$`).test(bare),
  );
};

/** The answers of the services the mock head does not mount, and what the config says once they are. */
async function serve(page: Page) {
  const keys: string[] = [];
  const me = { userId: '000000000000000000000001', name: user.name, email: user.email };
  const teams = createTeamsDouble({
    me,
    teams: [
      {
        id: TEAM,
        kind: 'made',
        name: 'Studio Nove',
        roles: [],
        people: [{ ...me, roles: ['owner'], joinedAt: '2026-12-01T10:00:00.000Z' }],
        invitations: [],
        owns: [],
      },
    ],
  });
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    return route.fulfill({
      response,
      json:
        json.sections == null
          ? json
          : {
              ...json,
              workspaceFilesEnabled: true,
              memoryBrowserEnabled: true,
              settingsEnabled: true,
              ownKeysEnabled: true,
            },
    });
  });
  await page.route(/\/api\/tenant\/teams(\/|\?|$)/, (route) => {
    const request = route.request();
    const answer = teams.handle(
      request.method(),
      new URL(request.url()).pathname,
      request.postData() ? request.postDataJSON() : undefined,
    );
    return route.fulfill({
      status: answer.status,
      headers: answer.headers,
      ...(answer.body === undefined ? {} : { json: answer.body }),
    });
  });
  await page.route(/\/api\/tenant\/accounts(\/|\?|$)/, async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      keys.push(request.postDataJSON().provider);
      await withMongo((db) =>
        db
          .collection('users')
          .updateOne({ email: user.email }, { $set: { ownKeyProviders: keys } }),
      );
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        proxy: { state: 'off' },
        services: [],
        accounts: [],
        keys: {
          offered: [
            { provider: 'vendor-anthropic', label: 'Anthropic', kind: 'anthropic' },
            { provider: 'vendor-openai', label: 'OpenAI', kind: 'openai' },
            { provider: 'vendor-google', label: 'Google', kind: 'google' },
          ],
          mine: keys.map((provider) => ({
            provider,
            label: 'Anthropic',
            kind: 'anthropic',
            state: 'ok',
            addedAt: '2026-12-29T09:00:00.000Z',
          })),
        },
      },
    });
  });
  await page.route('**/api/tenant/library/rules**', (route) =>
    route.fulfill({
      json: {
        files: {
          profile: 'I run a small design studio.',
          rules: 'Short answers first.',
          writing: '',
        },
        tokens: 14,
        limit: 2000,
      },
    }),
  );
  await page.route('**/api/workspace/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path') ?? '';
    if (url.pathname.endsWith('/file')) {
      return route.fulfill({
        contentType: 'application/octet-stream',
        body: 'Quote for October\n\nDesign work, three days.\n',
      });
    }
    return route.fulfill({
      json: {
        path,
        truncated: false,
        entries:
          path === ''
            ? [{ name: 'main', type: 'folder', size: 0, modifiedAt: null }]
            : [
                {
                  name: 'quote-october.txt',
                  type: 'file',
                  size: 420,
                  modifiedAt: '2026-12-20T09:00:00.000Z',
                },
              ],
      },
    });
  });
  await page.route('**/api/memory-browser/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      json: path.endsWith('/tags')
        ? { tags: [] }
        : {
            bank: 'person-bank',
            items: [
              {
                id: 'm1',
                text: 'Nora bills the studio work on the last Friday of the month.',
                type: 'world',
                tags: [],
                invalidated: false,
                edited: false,
                redacted: false,
                at: '2026-12-20T09:00:00.000Z',
                removable: true,
                provenance: { kind: 'none' },
              },
            ],
            counts: { all: 1 },
            retaining: 0,
            nextOffset: null,
          },
    });
  });
}

/** Every request the page makes of the head, and what is wrong with any of them. */
function watch(page: Page, origin: string): string[] {
  const wrong: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    /* A request with no session is anybody's: the sign-in page reads the banner. */
    const theirs = request.headers().authorization != null;
    if (theirs && pathname.startsWith('/api/') && !allowed(request.method(), pathname)) {
      wrong.push(`not on the list: ${request.method()} ${pathname}`);
    }
    /* What is sent during an answer waits in the page: no steering and no queue of the server's, with a session or without. */
    if (/\/(?:steer|queued-turns)(?:\/|$)/.test(pathname)) {
      wrong.push(`asked: ${request.method()} ${pathname}`);
    }
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    const { pathname } = url;
    /* Whatever the app asks and the head refuses or fails on, a picture or a script too, with a session or without. */
    if (url.origin === origin && response.status() >= 400) {
      wrong.push(`${response.status()}: ${response.request().method()} ${pathname}`);
    }
  });
  page.on('pageerror', (error) => wrong.push(`page error: ${error.message}`));
  return wrong;
}

async function makePerson(request: APIRequestContext) {
  await cleanupUser(user);
  const registered = await request.post('/api/auth/register', {
    data: { ...user, confirm_password: user.password },
  });
  expect(registered.ok()).toBeTruthy();
  await withMongo(async (db) => {
    const found = await db.collection('users').findOne({ email: user.email });
    await db.collection('users').updateOne(
      { email: user.email },
      {
        $set: {
          role: 'PERSON',
          'personalization.firstMinutes': 'look',
          'personalization.initiative': false,
        },
      },
    );
    const conversation = { user: found!._id.toString(), conversationId: CONVERSATION };
    await db.collection('conversations').deleteMany({ conversationId: CONVERSATION });
    await db.collection('messages').deleteMany({ conversationId: CONVERSATION });
    await db.collection('conversations').insertOne({
      ...conversation,
      endpoint: 'agents',
      agent_id: 'agent_outsider',
      title: 'October invoices',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.collection('messages').insertMany(
      [
        ['m-1', '00000000-0000-0000-0000-000000000000', true, 'When do I bill October?'],
        ['m-2', 'm-1', false, 'On the last Friday of the month.'],
      ].map(([messageId, parentMessageId, isCreatedByUser, text], at) => ({
        ...conversation,
        messageId,
        parentMessageId,
        isCreatedByUser,
        text,
        sender: isCreatedByUser ? 'User' : 'Vera',
        endpoint: 'agents',
        model: 'agent_outsider',
        createdAt: new Date(Date.now() + at),
        updatedAt: new Date(Date.now() + at),
      })),
    );
    await stampSeeded(db);
  });
}

test('somebody only in a team finds their own app and no closed door', async ({
  browser,
  request,
  baseURL,
}) => {
  /* Every page of theirs one after another, each given its moment to ask. */
  test.setTimeout(420_000);
  await makePerson(request);
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, baseURL });
  const page = await context.newPage();
  /* A control that is not there fails at once, not when the whole walk runs out of time. */
  page.setDefaultTimeout(30_000);
  const wrong = watch(page, new URL(baseURL!).origin);
  await serve(page);
  const shown: string[] = [];
  const look = async (where: string) => {
    /* The app polls, so the network is never idle: what a page asks as it opens has gone by now. */
    await page.waitForTimeout(1500);
    const text = `${await page.title()}\n${await page.locator('body').innerText()}`;
    const named = INSTALLATION.exec(text);
    if (named) {
      shown.push(
        `${where}: "${text.slice(Math.max(0, named.index - 80), named.index + 80).replace(/\n/g, ' | ')}"`,
      );
    }
  };

  await page.goto('/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByTestId('login-button').click();

  await expect(page).toHaveURL(/\/welcome\/look$/);
  await look('look');
  await page.getByRole('button', { name: 'Skip' }).click();
  await expect(page).toHaveURL(/\/welcome\/answer$/);
  await look('answer');
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/c\/new/);

  /* No key: a plain message where the composer is. */
  await expect(page.getByTestId('own-key-needed')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveCount(0);
  await look('new chat without a key');

  await page.getByRole('link', { name: 'Add your key' }).click();
  await expect(page).toHaveURL(/\/settings\?area=my-models/);
  await page.getByRole('button', { name: 'Add your key' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Anthropic').first().click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.locator('input[type="password"]').fill('sk-ant-test');
  await dialog.getByRole('button', { name: 'Check and save' }).click();
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await look('settings, models');

  await page.goto('/c/new');
  const composer = page.getByRole('textbox', { name: 'Message input' });
  await expect(composer).toHaveAttribute('placeholder', 'Message Vera');
  await composer.fill('Hello');
  await expect(page.getByTestId('send-button')).toBeEnabled();
  await composer.fill('');
  await page.getByTestId('model-chip-button').click();
  await expect(page.getByRole('menuitemradio', { name: /Claude Sonnet 5/ })).toBeVisible();
  await look('model picker');
  await page.getByRole('menuitemradio', { name: /Claude Opus 5/ }).click();
  await page.keyboard.press('/');
  await look('new chat');
  await page.keyboard.press('Escape');

  /*
   * No vendor answers here, so a run is a double that starts and never says a word: the head's own answers to the rest of what
   * the app asks around it are still read. `turns` is what was asked to be answered.
   */
  const turns: string[] = [];
  await page.route('**/api/agents/chat/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/agents/chat/stream/')) {
      return new Promise<void>(() => undefined);
    }
    if (pathname === '/api/agents/chat/abort') {
      return route.fulfill({ json: { success: true } });
    }
    if (request.method() === 'POST') {
      turns.push(request.postDataJSON().text);
      return route.fulfill({
        json: {
          streamId: CONVERSATION,
          conversationId: CONVERSATION,
          generationCreatedAt: Date.now(),
          status: 'started',
        },
      });
    }
    return route.fallback();
  });
  const stop = page.getByTestId('stop-generation-button');

  /* The first message of a new chat, stopped before a word came. */
  await page.goto('/c/new');
  await composer.fill('Hello');
  await composer.press('Enter');
  await expect(stop).toBeVisible();
  await look('first message');
  await stop.click();
  await expect(stop).toHaveCount(0);
  await look('first message stopped');

  await page.goto(`/c/${CONVERSATION}`);
  await expect(page.getByText('On the last Friday of the month.')).toBeVisible();
  await page.getByText('On the last Friday of the month.').hover();
  await page.getByTestId('model-chip-button').click();
  await Promise.all([
    page.waitForResponse('**/model-override'),
    page.getByRole('menuitemradio', { name: /Claude Haiku/ }).click(),
  ]);
  await page.reload();
  await expect(page.getByTestId('model-chip-button')).toHaveAccessibleName(/Claude Haiku/);
  await look('a chat');

  /* A message, another while the first is being answered, and stop. */
  await composer.fill('And November?');
  await composer.press('Enter');
  await expect(stop).toBeVisible();
  await composer.fill('December too.');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(page.getByText('December too.')).toBeVisible();
  expect(turns).toEqual(['Hello', 'And November?']);
  await look('sent during an answer');
  await stop.click();
  await expect(stop).toHaveCount(0);
  await look('stopped');
  await page.unroute('**/api/agents/chat/**');

  /* A file attached to the chat. */
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  await page.getByText('From Local Computer').click();
  const uploaded = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.startsWith('/api/files'),
  );
  await (
    await chooser
  ).setFiles({
    name: 'note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('October is billed on the last Friday.'),
  });
  expect((await uploaded).ok()).toBeTruthy();
  await expect(page.getByText('note.txt').first()).toBeVisible();
  await look('attached');

  /* The open chat's own menu: export, rename and delete, and nothing the head would refuse. */
  await page.getByRole('button', { name: 'Chat options' }).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Export', 'Rename', 'Delete']);
  await page.keyboard.press('Escape');

  await page.getByTestId('convo-item').first().hover();
  await page
    .getByRole('button', { name: /Conversation Menu Options|Chat options/ })
    .first()
    .click();
  await look('chat menu');
  await page.keyboard.press('Escape');

  /* Exported, renamed and deleted from that menu. An item that opens a dialog leaves its menu open behind it, so each
   * starts from the chat opened anew. */
  const options = page.getByRole('button', { name: 'Chat options' });
  const dialogBox = page.getByRole('dialog');
  const pick = async (item: string) => {
    await page.goto(`/c/${CONVERSATION}`);
    await expect(page.getByText('On the last Friday of the month.')).toBeVisible();
    await options.click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  await pick('Export');
  const download = page.waitForEvent('download');
  await dialogBox.getByRole('button', { name: 'Export' }).click();
  await download;
  await look('exported');
  await pick('Rename');
  await dialogBox.getByRole('textbox').fill('November invoices');
  await dialogBox.getByRole('textbox').press('Enter');
  await look('renamed');
  await pick('Delete');
  await expect(dialogBox).toContainText('November invoices');
  await dialogBox.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/\/c\/new/);
  await expect(page.getByTestId('convo-item')).toHaveCount(0);
  await look('deleted');

  await page.getByTestId('nav-user').click();
  await look('account menu');
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
  await look('shortcuts');
  await page.keyboard.press('Escape');

  /* Every entry of the rail, as it is pressed. */
  const rail = page.getByRole('complementary', { name: 'Control Panel' });
  await page.goto('/c/new');
  const entries = ['Chat History', 'My rules', 'Files', 'Memory', 'Settings'];
  /* These entries and no other: the open panel beside them has buttons of its own, which are not the rail's. */
  await expect(rail.locator('button[data-testid^="nav-panel-"]')).toHaveCount(entries.length);
  for (const entry of [...entries.slice(1), entries[0]]) {
    await rail.getByRole('button', { name: entry, exact: true }).click();
    await look(`rail: ${entry}`);
  }

  for (const [path, seen] of [
    ['/files', 'quote-october.txt'],
    ['/memory', 'last Friday of the month'],
    ['/skills/rules', 'I run a small design studio.'],
    ['/settings?area=account', 'Your address and how you sign in.'],
    ['/settings?area=device', 'Theme'],
    ['/settings?area=data', 'Delete account'],
    [`/teams/${TEAM}`, 'Studio Nove'],
  ]) {
    await page.goto(path);
    await expect(page.getByText(seen).first()).toBeVisible();
    await look(path);
  }

  /* An address that is the installation's: back to their own chat, with nothing asked of it. */
  for (const path of ['/agents', '/schedules', '/approvals', '/artifacts', '/projects', '/guide']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/c\/new/);
  }

  expect([...new Set(wrong)]).toEqual([]);
  expect(shown).toEqual([]);
  await context.close();
  await cleanupUser(user);
});
