/**
 * TENANT-ONLY: a project given to a team and taken back, in the panel that says who sees it, against the real head with teams on
 * (`docs/develop/identity.md`, "Teams as a principal"). It starts a head of its own at the `teams` project's address: the rest of
 * the suite holds the pages of an installation without teams. The team is written as the team's page would leave it.
 */
import path from 'node:path';
import { once } from 'node:events';
import { ObjectId } from 'mongodb';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { getE2EUser } from '../../setup/user';
import { expect, test } from './fixtures';
import { stampSeeded, withMongo } from './db';

const TEAM = 'E2E Rebase';
const PROJECT = 'E2E team project';
/* Somebody else's, given to the team: what a member takes out of it. */
const THEIRS = 'E2E shared project';
const CHAT = 'E2E shared chat';
const AUTHOR = 'team-sharing-author@example.com';

async function cleanup() {
  await withMongo(async (db) => {
    const teams = await db.collection('verateams').find({ name: TEAM }).toArray();
    const ids = teams.map((team) => team._id);
    await db.collection('veramemberships').deleteMany({ teamId: { $in: ids } });
    await db.collection('aclentries').deleteMany({ principalId: { $in: ids } });
    await db.collection('verateams').deleteMany({ name: TEAM });
    await db.collection('chatprojects').deleteMany({ name: { $in: [PROJECT, THEIRS] } });
    await db.collection('sharedlinks').deleteMany({ title: CHAT });
    await db.collection('users').deleteMany({ email: AUTHOR });
  });
}

let head: ChildProcess | undefined;

/** The second head, on the first one's database: started here so that only the run holding this spec pays for it. */
async function startHead(url: string) {
  const { port, origin } = new URL(url);
  const access = JSON.parse(process.env.TENANT_ACCESS ?? '{}');
  head = spawn(
    process.execPath,
    [path.resolve(__dirname, '../../setup/start-server-own-agents.js')],
    {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        /* A link is served only while its author is somebody the file lets share. */
        TENANT_ACCESS: JSON.stringify({
          ...access,
          roles: [
            ...(access.roles ?? []),
            { name: 'team-authors', members: [AUTHOR], grants: ['sharing'] },
          ],
          teams: { name: 'E2E Home' },
        }),
        /* The panel on a project's page is there where a projects service is; nothing here needs its answers. */
        TENANT_PROJECTS_URL: 'http://127.0.0.1:9',
        PROJECTS_API_KEY: 'e2e-projects-key',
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

const teamId = new ObjectId();

test.beforeAll(async () => {
  test.setTimeout(150_000);
  await startHead(test.info().project.use.baseURL as string);
  await cleanup();
  await withMongo(async (db) => {
    const person = await db.collection('users').findOne({ email: getE2EUser().email });
    await db
      .collection('verateams')
      .insertOne({ _id: teamId, kind: 'made', name: TEAM, createdAt: new Date() });
    await db
      .collection('veramemberships')
      .insertOne({ teamId, userId: person!._id, roles: ['owner'], joinedAt: new Date() });
    await stampSeeded(db);
  });
});

test.afterAll(async () => {
  await cleanup();
  await stopHead();
});

const grants = () =>
  withMongo(async (db) =>
    (await db.collection('aclentries').find({ principalId: teamId }).toArray()).map(
      (row) => row.permBits,
    ),
  );

test('a project is given to a team and taken back after a yes', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/projects');
  await page.getByRole('button', { name: 'New project' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Project name' }).fill(PROJECT);
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(PROJECT) })).toBeVisible();

  await page.getByTestId('audience-button').click();
  const level = page.getByTestId(`project-share-team-level-${teamId}`);
  await level.click();
  await page.getByRole('option', { name: 'Can edit' }).click();
  await expect(page.getByTestId('project-share-becomes')).toHaveText(
    `It becomes ${TEAM}'s. If you leave, it stays there.`,
  );
  await page.getByTestId('project-share-save').click();
  await expect.poll(grants).toEqual([3]);
  await expect(page.getByTestId('audience-button')).toContainText(TEAM);

  /* Without the grant to share there is no panel: "Stop sharing" in the menu asks what taking it out asks, before it writes. */
  await page.route('**/api/roles/*', async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    if (role.permissions?.SHARED_LINKS) {
      role.permissions.SHARED_LINKS.CREATE = false;
    }
    await route.fulfill({ response, json: role });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Project options' }).click();
  await page.getByRole('menuitem', { name: 'Stop sharing' }).click();
  await expect(page.getByTestId('team-take-out')).toContainText('Nobody else will see it.');
  expect(await grants()).toEqual([3]);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.unroute('**/api/roles/*');
  await page.reload();
  await page.getByTestId('audience-button').click();

  await level.click();
  await page.getByRole('option', { name: 'No access' }).click();
  await page.getByTestId('project-share-save').click();
  await expect(page.getByTestId('project-share-take')).toBeVisible();
  expect(await grants()).toEqual([3]);
  await page.getByTestId('project-share-take-confirm').click();
  await expect.poll(grants).toEqual([]);
});

test('a member takes a project and a chat shared with a team out of it', async ({ page }) => {
  test.setTimeout(90_000);
  const project = new ObjectId();
  const link = new ObjectId();
  await withMongo(async (db) => {
    const author = new ObjectId();
    const now = new Date();
    await db.collection('users').insertOne({
      _id: author,
      email: AUTHOR,
      name: 'Another author',
      role: 'USER',
      provider: 'local',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('chatprojects').insertOne({
      _id: project,
      user: String(author),
      name: THEIRS,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('sharedlinks').insertOne({
      _id: link,
      shareId: `team-sharing-${link}`,
      conversationId: `team-sharing-${link}`,
      user: String(author),
      title: CHAT,
      messages: [],
      createdAt: now,
      updatedAt: now,
    });
    for (const [resourceType, resourceId] of [
      ['project', project],
      ['sharedLink', link],
    ] as const) {
      await db.collection('aclentries').insertOne({
        principalType: 'team',
        principalId: teamId,
        principalModel: 'VeraTeam',
        resourceType,
        resourceId,
        permBits: 1,
        grantedAt: now,
      });
    }
    await stampSeeded(db);
  });
  const held = (resourceId: ObjectId) => () =>
    withMongo((db) =>
      db.collection('aclentries').countDocuments({ principalId: teamId, resourceId }),
    );
  const takeOut = page.getByRole('menuitem', { name: `Take out of ${TEAM}` });
  const yes = page.getByRole('button', { name: 'Take away' });

  await page.goto(`/projects/${project}`);
  await expect(page.getByRole('heading', { name: new RegExp(THEIRS) })).toBeVisible();
  await page.getByRole('button', { name: 'Project options' }).click();
  await takeOut.click();
  expect(await held(project)()).toBe(1);
  await yes.click();
  await expect.poll(held(project)).toBe(0);

  await page.goto('/c/new');
  await page.getByRole('button', { name: `More options: ${CHAT}` }).click();
  await takeOut.click();
  expect(await held(link)()).toBe(1);
  await yes.click();
  await expect.poll(held(link)).toBe(0);
  await expect(page.getByRole('button', { name: `More options: ${CHAT}` })).toHaveCount(0);
});
