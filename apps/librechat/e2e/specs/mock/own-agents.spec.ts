/**
 * TENANT-ONLY: an agent of a person's own is made on its sheet, talked to at once, changed and deleted, and its chat then
 * reads with the refusal in the composer's place (`docs/develop/head/new-chat.md`, "Agents of a person's own"). This spec
 * alone runs against a head with `VERA_OWN_AGENTS`, which it starts at the `own-agents` project's address and stops; no sync
 * runs here, so the first agent and the base the head builds on are written as the sync would leave them.
 */
import path from 'node:path';
import { once } from 'node:events';
import { ObjectId } from 'mongodb';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { getE2EUser } from '../../setup/user';
import { MOCK_ENDPOINTS, MOCK_REPLY_TEXT, NEW_CHAT_PATH, mockReply, sendMessage } from './helpers';
import { expect, test } from './fixtures';
import { withMongo } from './db';

const ADMIN = 'own-agents-admin@example.com';
const FIRST = 'agent_e2e_own_first';
const BASE = 'agent_e2e_own_base';

async function cleanup() {
  await withMongo(async (db) => {
    const person = await db.collection('users').findOne({ email: getE2EUser().email });
    if (person) {
      await db.collection('personagents').deleteMany({ user: person._id });
      await db.collection('agents').deleteMany({ author: person._id, id: /^agent_own_/ });
    }
    await db.collection('agents').deleteMany({ id: { $in: [FIRST, BASE] } });
    await db.collection('users').deleteMany({ email: ADMIN });
  });
}

let head: ChildProcess | undefined;

/** The second head, on the first one's database: started here so that only the run holding this spec pays for it. */
async function startHead(url: string) {
  const { port, origin } = new URL(url);
  head = spawn(
    process.execPath,
    [path.resolve(__dirname, '../../setup/start-server-own-agents.js')],
    {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        VERA_OWN_AGENTS: 'true',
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
}

async function stopHead() {
  if (!head || head.exitCode != null || head.signalCode != null) {
    return;
  }
  const exited = once(head, 'exit');
  head.kill('SIGTERM');
  await exited;
}

test.beforeAll(async () => {
  test.setTimeout(150_000);
  await startHead(test.info().project.use.baseURL as string);
  await cleanup();
  await withMongo(async (db) => {
    const author = new ObjectId();
    const now = new Date();
    await db.collection('users').insertOne({
      _id: author,
      email: ADMIN,
      name: 'Sync account',
      role: 'ADMIN',
      provider: 'local',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    const agent = {
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
      tools: [],
      author,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection('agents').insertMany([
      { ...agent, id: FIRST, name: 'E2E first agent', instructions: 'Help.', category: 'general' },
      {
        ...agent,
        id: BASE,
        name: 'E2E base',
        instructions: 'The rules of this installation.',
        category: 'own-base',
        subagents: { enabled: false, allowSelf: false, agent_ids: [FIRST] },
      },
    ]);
  });
});

test.afterAll(async () => {
  await stopHead();
  await cleanup();
});

test('an agent of one’s own is made, talked to, changed and deleted', async ({ page }) => {
  await page.goto(NEW_CHAT_PATH);
  await page.goto('/agents');
  await page.getByRole('link', { name: 'New agent' }).click();
  await expect(page).toHaveURL(/\/agents\/new$/);
  await page.getByRole('button', { name: 'Fill it in myself' }).click();

  await page.getByRole('textbox', { name: 'Name' }).fill('Ledger');
  await page.getByRole('textbox', { name: 'Instructions' }).fill('Read the invoices.');
  await page.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(/\/agents\/own-[0-9a-f]{24}$/);
  const sheet = page.url();
  await expect(
    page.getByTestId('own-agent-sheet').getByText('Saved. You can talk to it now.'),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Talk to it' }).click();
  await expect(page).toHaveURL(/\/c\/new/);
  await sendMessage(page, 'Hello');
  await expect(mockReply(page)).toBeVisible();
  await expect(page).toHaveURL(/\/c\/(?!new)[^/?]+/);
  const chat = page.url();

  await page.goto(sheet);
  await page.getByRole('textbox', { name: 'Name' }).fill('Ledger two');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(
    page.getByRole('navigation', { name: 'Your agents' }).getByRole('link', { name: /Ledger two/ }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const question = page.getByRole('dialog', { name: 'Delete Ledger two?' });
  await expect(question.getByText('Stays')).toBeVisible();
  await question.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(page.getByRole('link', { name: /Ledger two/ })).toHaveCount(0);

  await page.goto(chat);
  await expect(page.getByTestId('gone-agent')).toBeVisible();
  await expect(mockReply(page)).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveCount(0);
  await page.getByRole('button', { name: /^New chat with / }).click();
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
});

test('an address of an agent that is not theirs says so, and starts no chat on it', async ({
  page,
}) => {
  const other = `own-${new ObjectId().toString()}`;
  await page.goto(NEW_CHAT_PATH);
  await page.goto(`/agents/${other}`);
  await expect(page.getByTestId('agent-not-here')).toContainText('This agent is not here.');
  await page.getByRole('link', { name: 'See your agents' }).click();
  await expect(page).toHaveURL(/\/agents$/);

  await page.goto(`/c/new?spec=${other}`);
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
  await expect(page).toHaveURL(/\/c\/new$/);
  /* The composer reads the address on a timer: a moment later nothing has set the chat up on it again. */
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId('gone-agent')).toHaveCount(0);
  await sendMessage(page, 'Hello');
  await expect(mockReply(page)).toBeVisible();
});

/* The mock head names no model to prepare a sheet with, so this is the path of a sheet Vera could not prepare. */
test('a sentence opens a sheet that is created only when the person says', async ({ page }) => {
  const sentence = 'Read the invoices and say which are late.';
  await page.goto('/agents/new');
  const box = page.getByRole('textbox', { name: 'What should it take care of?' });
  await box.fill(sentence);
  await page.reload();
  await expect(box).toHaveValue(sentence);
  await page.getByRole('button', { name: 'Prepare the agent' }).click();

  await expect(page).toHaveURL(/\/agents\/new\?sheet=1$/);
  await expect(
    page.getByTestId('own-agent-sheet').getByText(/^Vera could not prepare it\./),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Instructions' })).toHaveValue(sentence);
  const agents = page.getByRole('navigation', { name: 'Your agents' });
  await expect(agents.getByRole('link', { name: 'Late invoices' })).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Name' }).fill('Late invoices');
  await page.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(/\/agents\/own-[0-9a-f]{24}$/);
  await expect(agents.getByRole('link', { name: 'Late invoices' })).toBeVisible();
});

test('an agent is tried beside its sheet before it is saved', async ({ page }) => {
  await page.goto(NEW_CHAT_PATH);
  await page.goto('/agents/new?sheet=1');
  await page.getByRole('textbox', { name: 'Name' }).fill('Scout');

  const trial = page.getByTestId('agent-trial');
  const empty = trial.getByText(
    'Write to it as you would. In a trial it only reads, it changes nothing.',
  );
  await expect(empty).toBeVisible();
  await trial.getByRole('textbox', { name: 'Write a trial message' }).fill('Hello');
  await trial.getByTestId('send-button').click();
  await expect(trial.getByText(new RegExp(MOCK_REPLY_TEXT, 'i'))).toBeVisible({ timeout: 30_000 });

  await page.getByRole('textbox', { name: 'Instructions' }).fill('Read the invoices.');
  await expect(trial.getByText('The next message uses the new version.')).toBeVisible();

  await trial.getByRole('button', { name: 'Start again' }).click();
  await expect(empty).toBeVisible();
  await trial.getByRole('textbox', { name: 'Write a trial message' }).fill('Again');
  await trial.getByTestId('send-button').click();
  await expect(trial.getByText(new RegExp(MOCK_REPLY_TEXT, 'i'))).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(/\/agents\/own-[0-9a-f]{24}$/);

  /* Saving closed the trial: its chat is gone, and it was never a chat of the list. */
  await expect
    .poll(() =>
      withMongo((db) =>
        db
          .collection('conversations')
          .countDocuments({ agent_id: /^agent_own_/, expiredAt: { $ne: null } }),
      ),
    )
    .toBe(0);
});
