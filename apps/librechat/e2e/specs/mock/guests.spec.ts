import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';
import { applyRuntimeEnv } from '../../setup/runtimeEnv';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;
const randomSuffix = () => `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
/** Longer than the head's once-a-minute sweep, which ends the sessions and grants of a guest whose day is over. */
const SWEEP_WAIT_MS = 100_000;

async function connectToE2EDb() {
  applyRuntimeEnv();
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI must be available for guest mock e2e tests');
  }
  const client = new MongoClient(process.env.MONGO_URI);
  await client.connect();
  return { client, db: client.db() };
}

async function startChat(page: Page, message: string): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessage(page, message);
  expect(response.ok()).toBeTruthy();
  await expect(mockReply(page)).toBeVisible();
  await expect(page).toHaveURL(/\/c\/(?!new)[0-9a-fA-F-]{36}$/);
  return new URL(page.url()).pathname.split('/').pop() as string;
}

async function openShareDialog(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByTestId('share-conversation-menu-item').click();
  const dialog = page.getByTestId('chat-share-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * Moves a signed-in page to another address by the page's own location. `goto` is aborted (ERR_ABORTED) when the app is still
 * finishing a navigation of its own, which the guest page does right after it signs in; this waits for the address instead.
 */
async function visit(page: Page, path: string) {
  await page.evaluate((target) => window.location.assign(target), path);
  await page.waitForURL((url) => url.pathname + url.search === path, { timeout: 15000 });
}

test.describe('guests from outside', () => {
  test('a guest invited for one day reads the shared chat, sees nothing else, and is refused once the day is over, with its sessions ended', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(240000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for guest mock e2e tests');
    }
    const suffix = randomSuffix();
    const email = `guest-${suffix}@outside.example`;
    const password = `Guest-${suffix}-pw`;
    const message = `Shared with a guest ${suffix}`;
    const { client, db } = await connectToE2EDb();
    const guestContext = await browser.newContext({ storageState: undefined, baseURL });
    const guestPage = await guestContext.newPage();

    try {
      const conversationId = await startChat(page, message);
      await startChat(page, `A chat that is not shared ${suffix}`);
      await page.goto(`/c/${conversationId}`, { timeout: 10000 });
      const dialog = await openShareDialog(page);

      /** The invitation: an address and a number of days, and the link shown once. */
      await dialog.getByTestId('audience-more').locator('summary').click();
      const section = dialog.getByTestId('guest-invite');
      await expect(section).toBeVisible();
      await section.getByTestId('guest-invite-email').fill(email);
      await section.getByTestId('guest-invite-days').fill('1');
      const [invited] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            new URL(res.url()).pathname === '/api/tenant/guests' &&
            res.status() === 201,
          { timeout: 30000 },
        ),
        section.getByTestId('guest-invite-submit').click(),
      ]);
      const { guest, link } = (await invited.json()) as {
        guest: { id: string };
        link: string;
      };
      await expect(section.getByTestId('guest-invite-link')).toHaveText(link);

      /** Naming the guest in the dialog and sharing: the chat's access list holds one read-only person. */
      const [created, granted] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            res.url().includes(`/api/share/${conversationId}`) &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        page.waitForResponse(
          (res) =>
            res.request().method() === 'PUT' &&
            res.url().includes('/api/permissions/sharedLink/') &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        dialog.getByTestId('chat-share-save').click(),
      ]);
      const body = granted.request().postDataJSON() as {
        updated: Array<{ type: string; id: string; accessRoleId: string }>;
      };
      expect(body.updated.map((p) => [p.type, p.id, p.accessRoleId])).toEqual([
        ['user', guest.id, 'sharedLink_viewer'],
      ]);
      const { shareId } = (await created.json()) as { shareId: string };

      /** The guest opens the link, sets a password and lands on its own page. */
      await guestPage.goto(new URL(link).pathname + new URL(link).hash, { timeout: 15000 });
      await guestPage.locator('#password').fill(password);
      await guestPage.locator('#confirm_password').fill(password);
      await guestPage.locator('form button[type="submit"]').click();
      await guestPage.waitForURL(/\/guest/, { timeout: 15000 });
      await expect(guestPage.getByTestId('guest-home')).toBeVisible();
      await expect(guestPage.getByTestId('guest-bar-email')).toHaveText(email);

      /** It reads the chat it was given, and no one else's. */
      await visit(guestPage, `/share/${shareId}`);
      await expect(
        guestPage.getByTestId('messages-view').getByText(message, { exact: true }),
      ).toBeVisible();
      await expect(guestPage.getByRole('textbox', { name: 'Message input' })).toHaveCount(0);
      const elsewhere = await guestPage.request.get('/api/share/not-a-share-of-the-guest');
      expect(elsewhere.status()).toBe(404);
      await guestPage.evaluate((target) => window.location.assign(target), NEW_CHAT_PATH);
      await guestPage.waitForURL(/\/guest/, { timeout: 15000 });

      /** The password signs it in again, on the page made for it. */
      await guestPage.context().clearCookies();
      await guestPage.goto('/login/guest', { timeout: 15000 });
      await guestPage.getByLabel('Email').fill(email);
      await guestPage.getByLabel('Password').fill(password);
      await guestPage.getByTestId('login-button').click();
      await guestPage.waitForURL(/\/guest/, { timeout: 15000 });

      /** Its day is over: the next request is refused, with nothing swept yet. */
      const users = db.collection<{ email: string; _id: ObjectId; guestExpiresAt?: Date }>('users');
      const ended = new Date(Date.now() - DAY_MS);
      await users.updateOne({ email }, { $set: { guestExpiresAt: ended } });
      await db
        .collection('tenantguests')
        .updateOne({ userId: guest.id }, { $set: { expiresAt: ended } });
      /* Its session cannot be renewed, its password no longer signs it in, and the chat does not open, with nothing swept yet. */
      expect((await guestPage.request.post('/api/auth/refresh')).status()).toBeGreaterThanOrEqual(
        400,
      );
      const again = await guestPage.request.post('/api/auth/login', {
        data: { email, password },
      });
      expect(again.status()).toBeGreaterThanOrEqual(400);
      await guestPage.evaluate((target) => window.location.assign(target), `/share/${shareId}`);
      await guestPage.waitForLoadState('load');
      await expect(guestPage.getByText(message, { exact: true })).toHaveCount(0);

      /** And the sweep ends what remains: its sessions and its place on the chat's access list. */
      const sessions = db.collection('sessions');
      const acl = db.collection('aclentries');
      await expect
        .poll(
          async () =>
            (await sessions.countDocuments({ user: new ObjectId(guest.id) })) +
            (await acl.countDocuments({
              principalType: 'user',
              principalId: new ObjectId(guest.id),
            })),
          { timeout: SWEEP_WAIT_MS, intervals: [2000] },
        )
        .toBe(0);
      /** The owner's own chat and link are untouched. */
      await page.goto(`/c/${conversationId}`, { timeout: 15000 });
      await expect(page.getByText(message, { exact: true })).toBeVisible();
    } finally {
      await guestContext.close();
      await client.close();
    }
  });
});
