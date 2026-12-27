import { expect, test } from '@playwright/test';
import type { Browser, Locator, Page, Response } from '@playwright/test';
import { MongoClient } from 'mongodb';
import type { Collection, ObjectId } from 'mongodb';
import type { User } from '../../types';
import cleanupUser from '../../setup/cleanupUser';
import { applyRuntimeEnv } from '../../setup/runtimeEnv';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import { stampSeeded } from './db';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

type SharedLinkDoc = {
  _id?: ObjectId;
  conversationId: string;
  title?: string;
  user?: string;
  messages?: ObjectId[];
  shareId: string;
  isPublic?: boolean;
  expiredAt?: Date;
  closesAt?: Date;
  createdAt: Date;
  updatedAt: Date;
};

type StoredSharedLinkDoc = SharedLinkDoc & {
  _id: ObjectId;
  messages: ObjectId[];
};

type AclEntryDoc = {
  _id: ObjectId;
  principalType: string;
  resourceType: string;
  resourceId: ObjectId;
};

type UploadFixture = {
  name: string;
  mimeType: string;
  buffer: Buffer;
};

type SharedFile = {
  file_id?: string;
  filename?: string;
  filepath?: string;
};

type SharedPayload = {
  messages?: Array<{
    files?: SharedFile[];
    attachments?: SharedFile[];
  }>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const randomSuffix = () => `${Date.now()}-${Math.floor(Math.random() * 10000)}`;

/** The installation's owner is the signed-in e2e user; these two are plain members, which hold no `sharing` grant. */
const STRANGER: User = {
  email: 'testuser-c@example.com',
  name: 'Test User C',
  password: 'securepassword789',
};

async function uploadProviderFile(page: Page, fixture: UploadFixture) {
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const uploadOption = page.getByRole('button', { name: 'Upload to Provider', exact: true });
  await expect(uploadOption).toBeVisible();

  const fileChooserPromise = page.waitForEvent('filechooser');
  await uploadOption.click();
  const fileChooser = await fileChooserPromise;
  expect(await fileChooser.element().getAttribute('type')).toBe('file');

  const uploadResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().includes('/api/files') &&
      response.status() === 200,
    { timeout: 30000 },
  );
  await fileChooser.setFiles(fixture);
  const uploadResponse = await uploadResponsePromise;
  expect(uploadResponse.ok()).toBeTruthy();
}

/** Opens the shared page and answers what the head said about it. */
async function openShared(page: Page, shareId: string): Promise<Response> {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === `/api/share/${shareId}`,
    { timeout: 30000 },
  );
  await page.goto(`/share/${shareId}`, { timeout: 10000 });
  return answered;
}

async function connectToE2EDb() {
  applyRuntimeEnv();
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI must be available for shared-links mock e2e tests');
  }

  const client = new MongoClient(process.env.MONGO_URI);
  await client.connect();
  return { client, db: client.db() };
}

async function waitForSharedLink(
  sharedLinks: Collection<SharedLinkDoc>,
  shareId: string,
): Promise<StoredSharedLinkDoc> {
  const deadline = Date.now() + 15000;

  while (Date.now() < deadline) {
    const share = await sharedLinks.findOne({ shareId });
    if (share?._id && Array.isArray(share.messages) && share.messages.length > 0) {
      return share as StoredSharedLinkDoc;
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for persisted shared link ${shareId}`);
}

async function registerMember(page: Page, user: User) {
  await cleanupUser(user);
  const registered = await page.request.post('/api/auth/register', {
    data: {
      email: user.email,
      name: user.name,
      password: user.password,
      confirm_password: user.password,
    },
  });
  expect(registered.ok()).toBeTruthy();
}

/** A plain member of the installation, signed in a browser of their own. */
async function memberPage(browser: Browser, baseURL: string, user: User): Promise<Page> {
  const context = await browser.newContext({ storageState: undefined, baseURL });
  const page = await context.newPage();
  await registerMember(page, user);
  await page.goto('/login', { timeout: 10000 });
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByTestId('login-button').click();
  await page.waitForURL(/\/c\/new/, { timeout: 10000 });
  return page;
}

async function startChat(page: Page, message: string): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessage(page, message);
  expect(response.ok()).toBeTruthy();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await expect(mockReply(page)).toBeVisible();
  await expect(page).toHaveURL(/\/c\/(?!new)[0-9a-fA-F-]{36}$/);
  const conversationId = new URL(page.url()).pathname.split('/').pop();
  if (!conversationId) {
    throw new Error(`Could not parse conversation id from ${page.url()}`);
  }
  return conversationId;
}

async function openShareDialog(page: Page) {
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByTestId('share-conversation-menu-item').click();
  const dialog = page.getByTestId('chat-share-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The preview, the files switch, the expiry and the copy's own actions are in the panel's one fold. */
async function openMore(dialog: Locator) {
  await dialog.getByTestId('audience-more').locator('summary').click();
}

async function addPerson(dialog: Locator, user: User) {
  await dialog.getByPlaceholder('Find a person or a role').fill(user.name);
  await dialog
    .page()
    .getByRole('option', { name: new RegExp(user.name) })
    .first()
    .click();
  await expect(dialog.getByTestId('chat-share-people')).toContainText(user.name);
}

test.describe('shared chats', () => {
  test('shares a chat with a colleague who opens it read only, answers anyone else not found, and ends when the sharing stops', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for shared-link mock e2e tests');
    }

    const colleague = getSecondaryE2EUser();
    const suffix = randomSuffix();
    const message = `Shared with a colleague ${suffix}`;
    const colleaguePage = await memberPage(browser, baseURL, colleague);
    const strangerPage = await memberPage(browser, baseURL, STRANGER);

    try {
      const conversationId = await startChat(page, message);
      const dialog = await openShareDialog(page);
      const state = page.getByTestId('audience-button');
      await expect(state).toHaveText('Only you');
      await expect(dialog.getByTestId('chat-share-save')).toBeDisabled();

      /** What the people will see, before anything is shared. */
      await expect(dialog.getByTestId('chat-share-sees')).toContainText('2 messages, read only');
      await openMore(dialog);
      await expect(dialog.getByTestId('chat-share-expiry')).toContainText('after 30 days');
      await expect(dialog.getByTestId('chat-share-preview-lines')).toContainText(message);

      await addPerson(dialog, colleague);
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
      expect((created.request().postDataJSON() as { snapshotFiles?: boolean }).snapshotFiles).toBe(
        false,
      );
      const body = granted.request().postDataJSON() as {
        updated: Array<{ type: string; accessRoleId: string }>;
        public?: boolean;
      };
      expect(body.public).toBe(false);
      expect(body.updated.map((p) => [p.type, p.accessRoleId])).toEqual([
        ['user', 'sharedLink_viewer'],
      ]);
      await expect(page.getByTestId('audience-button')).toHaveText(colleague.name);
      const { shareId } = (await created.json()) as { shareId: string };

      /** The link stops working after the installation's days: 30 unless it says otherwise. Its end closes it and keeps the
       *  record, so nothing is stamped for the database to delete it by. */
      const { client, db } = await connectToE2EDb();
      try {
        const stored = await waitForSharedLink(
          db.collection<SharedLinkDoc>('sharedlinks'),
          shareId,
        );
        const lifetime = (stored.closesAt?.getTime() ?? 0) - Date.now();
        expect(lifetime).toBeGreaterThan(29 * DAY_MS);
        expect(lifetime).toBeLessThanOrEqual(30 * DAY_MS);
        expect(stored.expiredAt).toBeUndefined();
      } finally {
        await client.close();
      }

      /** The colleague opens it, and can only read it. */
      expect((await openShared(colleaguePage, shareId)).status()).toBe(200);
      await expect(
        colleaguePage.getByTestId('messages-view').getByText(message, { exact: true }),
      ).toBeVisible();
      await expect(colleaguePage.getByRole('textbox', { name: 'Message input' })).toHaveCount(0);

      /** Past its end it answers as a link that does not exist, and opens again once its end is ahead. */
      const clock = await connectToE2EDb();
      try {
        const links = clock.db.collection<SharedLinkDoc>('sharedlinks');
        const { closesAt } = await waitForSharedLink(links, shareId);
        await links.updateOne({ shareId }, { $set: { closesAt: new Date(Date.now() - 1000) } });
        expect((await openShared(colleaguePage, shareId)).status()).toBe(404);
        await links.updateOne({ shareId }, { $set: { closesAt } });
        expect((await openShared(colleaguePage, shareId)).status()).toBe(200);
      } finally {
        await clock.client.close();
      }

      /** Another member of the installation gets what a link that never existed gets. */
      expect((await openShared(strangerPage, shareId)).status()).toBe(404);
      await expect(strangerPage.getByText('Shared link not found')).toBeVisible();
      expect((await openShared(strangerPage, 'never-made-this-one')).status()).toBe(404);

      /** Someone signed out is sent to sign in and back to the link, which then opens. */
      const anonymous = await browser.newContext({ storageState: undefined, baseURL });
      try {
        const anonymousPage = await anonymous.newPage();
        await anonymousPage.goto(`/share/${shareId}`, { timeout: 10000 });
        await anonymousPage.waitForURL(/\/login/, { timeout: 15000 });
        expect(decodeURIComponent(anonymousPage.url())).toContain(`/share/${shareId}`);
        await anonymousPage.getByLabel('Email').fill(colleague.email);
        await anonymousPage.getByLabel('Password').fill(colleague.password);
        await anonymousPage.getByTestId('login-button').click();
        await anonymousPage.waitForURL(new RegExp(`/share/${shareId}`), { timeout: 15000 });
        await expect(
          anonymousPage.getByTestId('messages-view').getByText(message, { exact: true }),
        ).toBeVisible();
      } finally {
        await anonymous.close();
      }

      /** A role that holds no grant has no share action. */
      await startChat(colleaguePage, `A chat of the colleague ${suffix}`);
      await colleaguePage.getByRole('button', { name: 'Chat options' }).click();
      await expect(colleaguePage.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
      await expect(colleaguePage.getByTestId('share-conversation-menu-item')).toHaveCount(0);
      await colleaguePage.keyboard.press('Escape');

      /** Stopping the sharing ends access at once. */
      const [deleted] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'DELETE' &&
            res.url().includes(`/api/share/${shareId}`) &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        dialog.getByTestId('chat-share-stop').click(),
      ]);
      expect(deleted.ok()).toBeTruthy();
      await expect(state).toHaveText('Only you');
      expect((await openShared(colleaguePage, shareId)).status()).toBe(404);
      await expect(colleaguePage.getByText('Shared link not found')).toBeVisible();
    } finally {
      await colleaguePage.context().close();
      await strangerPage.context().close();
    }
  });

  test('lists a chat shared with a colleague beside their own, dotted until opened, and drops it when the sharing stops', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for shared-link mock e2e tests');
    }

    const colleague = getSecondaryE2EUser();
    const suffix = randomSuffix();
    const message = `Listed for a colleague ${suffix}`;
    const colleaguePage = await memberPage(browser, baseURL, colleague);

    try {
      await startChat(page, message);
      const dialog = await openShareDialog(page);
      await addPerson(dialog, colleague);
      const [created] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            new URL(res.url()).pathname.startsWith('/api/share/') &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        dialog.getByTestId('chat-share-save').click(),
      ]);
      await expect(dialog.getByTestId('chat-share-summary')).toHaveText(
        'Shared with 1 person or role.',
      );
      const { shareId } = (await created.json()) as { shareId: string };

      const row = colleaguePage
        .getByTestId('shared-with-me')
        .locator(`a[href$="/share/${shareId}"]`);
      await colleaguePage.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await expect(row).toHaveAccessibleName(/shared by Test User/);
      await expect(row.getByTestId('shared-chat-unread-dot')).toBeVisible();

      await row.click();
      await expect(
        colleaguePage.getByTestId('messages-view').getByText(message, { exact: true }),
      ).toBeVisible();

      /** The head remembers it: the dot is gone on a fresh load, not only in the page that opened it. */
      await colleaguePage.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await expect(row).toBeVisible();
      await expect(row.getByTestId('shared-chat-unread-dot')).toHaveCount(0);

      await dialog.getByTestId('chat-share-stop').click();
      await expect(dialog.getByTestId('chat-share-summary')).toHaveText(
        'Only you can see this chat.',
      );
      await colleaguePage.reload({ timeout: 10000 });
      await expect(colleaguePage.getByRole('textbox', { name: 'Message input' })).toBeVisible();
      await expect(row).toHaveCount(0);
    } finally {
      await colleaguePage.context().close();
    }
  });

  test('shares no file unless it is ticked, keeps the copy as it was until it is updated, and still migrates a link made before sharing went through ACLs', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for shared-link mock e2e tests');
    }

    const suffix = randomSuffix();
    const userMessage = `Shared link e2e ${suffix}`;
    const updatedMessage = `Updated shared link e2e ${suffix}`;
    const fileFixture: UploadFixture = {
      name: `shared-link-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`Shared link file fixture ${suffix}\n`),
    };
    const colleague = getSecondaryE2EUser();
    const colleaguePage = await memberPage(browser, baseURL, colleague);

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await uploadProviderFile(page, fileFixture);
      const response = await sendMessage(page, userMessage);
      expect(response.ok()).toBeTruthy();
      await expect(mockReply(page)).toBeVisible();
      await expect(page).toHaveURL(/\/c\/(?!new)[0-9a-fA-F-]{36}$/);
      const conversationUrl = new URL(page.url());
      const conversationId = conversationUrl.pathname.split('/').pop();

      const dialog = await openShareDialog(page);
      await expect(dialog.getByTestId('chat-share-sees')).toContainText('left out');
      await openMore(dialog);
      await expect(dialog.getByTestId('chat-share-files')).not.toBeChecked();
      await addPerson(dialog, colleague);
      const [created] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            res.url().includes(`/api/share/${conversationId}`) &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        dialog.getByTestId('chat-share-save').click(),
      ]);
      expect((created.request().postDataJSON() as { snapshotFiles?: boolean }).snapshotFiles).toBe(
        false,
      );
      const { shareId } = (await created.json()) as { shareId: string };
      await expect(page.getByTestId('audience-button')).toHaveText(colleague.name);
      await expect(page.getByTestId('header-shared-link-indicator')).toBeVisible();

      const left = await openShared(colleaguePage, shareId);
      expect(left.status()).toBe(200);
      const leftFiles = (((await left.json()) as SharedPayload).messages ?? []).flatMap((m) => [
        ...(m.files ?? []),
        ...(m.attachments ?? []),
      ]);
      expect(leftFiles).toHaveLength(0);
      await expect(
        colleaguePage.getByTestId('messages-view').getByRole('button', {
          name: fileFixture.name,
          exact: true,
        }),
      ).toHaveCount(0);

      /** The copy stays as it was until its owner updates it. */
      await page.keyboard.press('Escape');
      const again = await sendMessage(page, updatedMessage);
      expect(again.ok()).toBeTruthy();
      await expect(page.getByText(updatedMessage)).toBeVisible();
      await openShared(colleaguePage, shareId);
      await expect(
        colleaguePage.getByTestId('messages-view').getByText(updatedMessage),
      ).toHaveCount(0);

      const reopened = await openShareDialog(page);
      await openMore(reopened);
      await expect(reopened.getByTestId('chat-share-files')).not.toBeChecked();
      await reopened.getByTestId('chat-share-files').click();
      await expect(reopened.getByTestId('chat-share-files')).toBeChecked();
      const [refreshed] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === 'PATCH' &&
            res.url().includes(`/api/share/${shareId}`) &&
            res.status() === 200,
          { timeout: 30000 },
        ),
        /* A choice is saved by Save; "Update the copy" keeps the files choice the link already has. */
        reopened.getByTestId('chat-share-save').click(),
      ]);
      expect(
        (refreshed.request().postDataJSON() as { snapshotFiles?: boolean }).snapshotFiles,
      ).toBe(true);

      const included = await openShared(colleaguePage, shareId);
      expect(included.status()).toBe(200);
      const sharedFiles = (((await included.json()) as SharedPayload).messages ?? []).flatMap(
        (m) => [...(m.files ?? []), ...(m.attachments ?? [])],
      );
      const sharedFile = sharedFiles.find((file) => file.filename === fileFixture.name);
      expect(sharedFile?.filepath).toBe(`/api/share/${shareId}/files/${sharedFile?.file_id}`);
      await expect(
        colleaguePage.getByTestId('messages-view').getByText(updatedMessage),
      ).toBeVisible();
      await expect(
        colleaguePage.getByTestId('messages-view').getByRole('button', {
          name: fileFixture.name,
          exact: true,
        }),
      ).toBeVisible();

      /** A link made before shared links went through ACLs is still migrated to one when it is first opened. */
      const { client, db } = await connectToE2EDb();
      const aclEntries = db.collection<AclEntryDoc>('aclentries');
      const sharedLinks = db.collection<SharedLinkDoc>('sharedlinks');
      const legacyShareId = `legacy-${suffix}`;
      let legacyResourceId: ObjectId | undefined;
      try {
        const createdShare = await waitForSharedLink(sharedLinks, shareId);
        const insertResult = await sharedLinks.insertOne({
          shareId: legacyShareId,
          conversationId: createdShare.conversationId,
          title: createdShare.title ?? `Legacy shared link ${suffix}`,
          ...(createdShare.user ? { user: createdShare.user } : {}),
          messages: createdShare.messages,
          isPublic: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        legacyResourceId = insertResult.insertedId;
        await stampSeeded(db);

        await page.goto(`/share/${legacyShareId}`, { timeout: 10000 });
        await expect(
          page.getByTestId('messages-view').getByText(userMessage, { exact: true }),
        ).toBeVisible();

        await expect
          .poll(
            async () =>
              aclEntries.countDocuments({
                resourceType: 'sharedLink',
                resourceId: legacyResourceId,
                principalType: 'public',
              }),
            { timeout: 15000 },
          )
          .toBe(1);
      } finally {
        if (legacyResourceId) {
          await Promise.all([
            aclEntries.deleteMany({ resourceId: legacyResourceId }),
            sharedLinks.deleteOne({ _id: legacyResourceId }),
          ]);
        }
        await client.close();
      }

      /** Stopping the sharing from the list of one's own links ends it too. */
      await page.goto(conversationUrl.pathname, { timeout: 10000 });
      const last = await openShareDialog(page);
      await openMore(last);
      await last.getByTestId('chat-share-stop').click();
      await expect(page.getByTestId('audience-button')).toHaveText('Only you');
      await expect(page.getByTestId('header-shared-link-indicator')).toHaveCount(0);
      expect((await openShared(colleaguePage, shareId)).status()).toBe(404);
    } finally {
      await colleaguePage.context().close();
    }
  });
});
