/**
 * TENANT-ONLY: an agent of a person's own is made on its sheet, talked to at once, changed and deleted, and its chat then
 * reads with the refusal in the composer's place (`docs/develop/head/new-chat.md`, "Agents of a person's own"). This spec
 * alone runs against a head with `VERA_OWN_AGENTS` (the `own-agents` project); no sync runs here, so the first agent and the
 * base the head builds on are written as the sync would leave them.
 */
import { ObjectId } from 'mongodb';
import { getE2EUser } from '../../setup/user';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, mockReply, sendMessage } from './helpers';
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

test.beforeAll(async () => {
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

test.afterAll(cleanup);

test('an agent of one’s own is made, talked to, changed and deleted', async ({ page }) => {
  await page.goto(NEW_CHAT_PATH);
  await page.goto('/agents');
  await page.getByRole('link', { name: 'New agent' }).click();
  await expect(page).toHaveURL(/\/agents\/new$/);

  await page.getByRole('textbox', { name: 'Name' }).fill('Ledger');
  await page.getByRole('textbox', { name: 'Instructions' }).fill('Read the invoices.');
  await page.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(/\/agents\/own-[0-9a-f]{24}$/);
  const sheet = page.url();
  await expect(page.getByText('Saved. You can talk to it now.')).toBeVisible();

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
