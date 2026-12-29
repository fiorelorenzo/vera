/**
 * TENANT-ONLY: an agent of the old builder, where there is one builder: its author and a person it was shared with read its
 * name, no picker offers it, its author brings it over, saves it under its own name, talks to the new one, deletes the old
 * one and rereads the old chat (`docs/develop/head/new-chat.md`, "Agents made with the old builder"). Its head is its own,
 * as for `own-agents.spec.ts`. With `VERA_SHOTS` set to a directory it also pictures the list and the delete dialog, in
 * Italian.
 */
import path from 'node:path';
import { once } from 'node:events';
import { hash } from 'bcryptjs';
import { ObjectId } from 'mongodb';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Page } from '@playwright/test';
import { getE2EUser } from '../../setup/user';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, mockReply, sendMessage } from './helpers';
import { expect, test } from './fixtures';
import { withMongo } from './db';

test.use({ actionTimeout: 10_000 });

const SYNC = 'old-agents-sync@example.com';
const OTHER = { email: 'old-agents-marta@example.com', password: 'securepassword123' };
const FIRST = 'agent_e2e_old_first';
const BASE = 'agent_e2e_old_base';
const OLD = 'agent_e2e_old_ledger';
const NAME = 'Old ledger';
/** This spec's row: other specs of the shard leave old agents of the same person. */
const oldRow = (page: Page) => page.getByTestId('old-agent').filter({ hasText: NAME });
const chatId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

async function cleanup() {
  await withMongo(async (db) => {
    const me = await db.collection('users').findOne({ email: getE2EUser().email });
    if (me) {
      await db.collection('personagents').deleteMany({ user: me._id });
      await db.collection('agents').deleteMany({ author: me._id, id: /^agent_(own|e2e_old)_/ });
      await db.collection('schedules').deleteMany({ agent_id: OLD });
      await db.collection('users').updateOne({ _id: me._id }, { $unset: { favorites: 1 } });
    }
    await db.collection('agents').deleteMany({ id: { $in: [FIRST, BASE, OLD] } });
    await db.collection('conversations').deleteMany({ agent_id: OLD });
    await db.collection('messages').deleteMany({ conversationId: { $in: [chatId(1), chatId(2)] } });
    await db.collection('users').deleteMany({ email: { $in: [SYNC, OTHER.email] } });
  });
}

async function seed() {
  await withMongo(async (db) => {
    const now = new Date();
    const before = new Date(Date.now() - 86_400_000);
    const sync = new ObjectId();
    const other = new ObjectId();
    const account = { provider: 'local', emailVerified: true, createdAt: now, updatedAt: now };
    await db.collection('users').insertMany([
      { ...account, _id: sync, email: SYNC, name: 'Sync account', role: 'ADMIN' },
      {
        ...account,
        _id: other,
        email: OTHER.email,
        name: 'Marta',
        role: 'USER',
        password: await hash(OTHER.password, 10),
        termsAccepted: true,
      },
    ]);
    const me = await db.collection('users').findOne({ email: getE2EUser().email });
    const agent = {
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
      tools: [],
      instructions: 'Read the invoices.',
      createdAt: before,
      updatedAt: before,
    };
    await db.collection('agents').insertMany([
      { ...agent, author: sync, id: FIRST, name: 'E2E first agent', category: 'general' },
      {
        ...agent,
        author: sync,
        id: BASE,
        name: 'E2E base',
        category: 'own-base',
        subagents: { enabled: false, allowSelf: false, agent_ids: [FIRST] },
      },
    ]);
    const { insertedId } = await db
      .collection('agents')
      .insertOne({ ...agent, author: me!._id, id: OLD, name: NAME });
    for (const [person, roleId] of [
      [me!._id, 'agent_owner'],
      [other, 'agent_viewer'],
    ] as const) {
      const role = await db.collection('accessroles').findOne({ accessRoleId: roleId });
      await db.collection('aclentries').insertOne({
        principalType: 'user',
        principalId: person,
        principalModel: 'User',
        resourceType: 'agent',
        resourceId: insertedId,
        permBits: role!.permBits,
        roleId: role!._id,
        grantedBy: me!._id,
        grantedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const [n, person] of [
      [1, me!._id],
      [2, other],
    ] as const) {
      const chat = { conversationId: chatId(n), user: String(person), endpoint: 'agents' };
      await db.collection('conversations').insertOne({
        ...chat,
        title: `Chat ${n} with it`,
        agent_id: OLD,
        pinned: n === 1,
        isArchived: false,
        createdAt: now,
        updatedAt: now,
      });
      await db.collection('messages').insertOne({
        ...chat,
        messageId: `${chatId(n)}-m`,
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        isCreatedByUser: true,
        sender: 'User',
        text: `Words of chat ${n}`,
        createdAt: now,
        updatedAt: now,
      });
    }
    await db.collection('schedules').insertOne({
      user: me!._id,
      name: 'Morning round',
      agent_id: OLD,
      prompt: 'Read them.',
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'Europe/Rome',
      target: 'new',
      enabled: true,
      nextRunAt: new Date(Date.now() + 86_400_000),
      createdAt: now,
      updatedAt: now,
    });
    await db
      .collection('users')
      .updateOne({ _id: me!._id }, { $set: { favorites: [{ agentId: OLD }] } });
  });
}

let head: ChildProcess | undefined;

test.beforeAll(async () => {
  test.setTimeout(150_000);
  const { port, origin } = new URL(test.info().project.use.baseURL as string);
  head = spawn(
    process.execPath,
    [path.resolve(__dirname, '../../setup/start-server-own-agents.js')],
    {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        VERA_OWN_AGENTS: 'true',
        TENANT_SYNCED_AGENTS: JSON.stringify([FIRST, BASE]),
        PORT: port,
        DOMAIN_CLIENT: origin,
        DOMAIN_SERVER: origin,
      },
      stdio: 'inherit',
    },
  );
  await expect
    .poll(
      () =>
        fetch(origin)
          .then((response) => response.ok)
          .catch(() => false),
      { timeout: 120_000, intervals: [1_000] },
    )
    .toBe(true);
  await cleanup();
  await seed();
});

test.afterAll(async () => {
  if (head && head.exitCode == null && head.signalCode == null) {
    const exited = once(head, 'exit');
    head.kill('SIGTERM');
    await exited;
  }
  await cleanup();
});

/** The chat's header, which shows the agent the chat is with. */
const header = (page: Page) =>
  page.getByRole('main').getByRole('button', { name: 'Select a model' });

async function picture(page: Page, out: string) {
  await page.evaluate(() => localStorage.setItem('lang', JSON.stringify('it-IT')));
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto('/agents');
    await expect(oldRow(page)).toBeVisible();
    await page.screenshot({ path: `${out}/list-${width}.png` });
    await page.getByRole('button', { name: `Altro per ${NAME}` }).click();
    await page.getByRole('menuitem', { name: 'Elimina' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('altra persona')).toBeVisible();
    await page.screenshot({ path: `${out}/delete-${width}.png` });
    await dialog.getByRole('button', { name: 'Annulla' }).click();
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => localStorage.setItem('lang', JSON.stringify('en-US')));
}

test('an agent of the old builder is read where it is, brought over and deleted', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await page.goto(NEW_CHAT_PATH);

  await page.goto(`/c/${chatId(1)}`);
  await expect(header(page)).toContainText(NAME);
  await expect(page.getByText('Words of chat 1')).toBeVisible();
  /* Its pin is not drawn; the pinned chat on it is. */
  await expect(page.getByTestId('favorite-item')).toHaveCount(0);
  /* What "Make recurring" hands the schedules page, which forgets it once read. */
  await page.evaluate(() => {
    const push = history.pushState.bind(history);
    history.pushState = (state, title, url) => {
      Object.assign(window, { pushed: state });
      push(state, title, url);
    };
  });
  await page.getByText('Words of chat 1').hover();
  await page.getByTestId('make-recurring-button').click();
  await expect(page).toHaveURL(/\/schedules/);
  const prefill = await page.evaluate(
    () =>
      (window as unknown as { pushed: { usr: { prefill: { prompt: string; agent_id?: string } } } })
        .pushed.usr.prefill,
  );
  expect(prefill.prompt).toBe('Words of chat 1');
  expect(prefill.agent_id).not.toBe(OLD);
  await page.keyboard.press('Escape');
  await expect(page.getByText(NAME).first()).toBeVisible();

  await page.goto(NEW_CHAT_PATH);
  const box = page.getByRole('textbox', { name: 'Message input' });
  await box.pressSequentially('@');
  await expect(page.getByRole('option').first()).toBeVisible();
  await expect(page.getByRole('option', { name: NAME })).toHaveCount(0);
  await box.fill('');
  await page.goto(`/c/new?agent_id=${OLD}`);
  await expect(page).toHaveURL(/\/agents$/);

  const marta = await browser.newContext({
    baseURL: test.info().project.use.baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const hers = await marta.newPage();
  await hers.goto('/login');
  await hers.getByLabel('Email').fill(OTHER.email);
  await hers.getByLabel('Password').fill(OTHER.password);
  await hers.getByTestId('login-button').click();
  await expect(hers).toHaveURL(/\/c\/new/);
  await hers.goto(`/c/${chatId(2)}`);
  await expect(header(hers)).toContainText(NAME);
  await marta.close();

  if (process.env.VERA_SHOTS) {
    await picture(page, process.env.VERA_SHOTS);
  }

  await page.goto('/agents');
  await oldRow(page).getByRole('button', { name: 'Bring it here' }).click();
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue(NAME);
  await page.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(/\/agents\/own-[0-9a-f]{24}$/);
  const sheet = page.url();
  await page.getByRole('button', { name: 'Talk to it' }).click();
  await sendMessage(page, 'Hello');
  await expect(mockReply(page)).toBeVisible();

  await page.goto(sheet);
  await page.goto('/agents');
  await page.getByRole('button', { name: `More for ${NAME}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const question = page.getByRole('dialog');
  await expect(question.getByText('1 other person uses it and loses it too.')).toBeVisible();
  await question.getByRole('button', { name: 'Delete' }).click();
  await expect(oldRow(page)).toHaveCount(0);
  await expect(page.getByRole('link', { name: new RegExp(NAME) })).toBeVisible();

  await page.goto(`/c/${chatId(1)}`);
  await expect(page.getByText('Words of chat 1')).toBeVisible();
});
