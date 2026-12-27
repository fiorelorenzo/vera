/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * A helper's browser call brings the browser forward like the voice's own: the panel on a computer, the strip on a phone,
 * with the step under way in words. The head, the stream of the helper's updates and the page are real; only the live
 * browser service is stood in for (its three routes are answered here), since the suite has no browser to serve.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import {
  cleanupAgent,
  closeMobileDrawer,
  selectAgentVoice,
  uniqueAgentName,
} from './agents.helpers';
import { MOCK_ENDPOINTS, getAccessToken, requestJson, sendMessage } from './helpers';

const HELPER_BROWSER_MARKER = 'E2E_HELPER_BROWSER:';

const profile = {
  name: 'browser',
  label: { en: 'Personal' },
  running: true,
  handoff: false,
  handoffBy: null,
};

/** A deployment with a live browser service: its switch, its picture stream and its activity feed. */
async function serveLiveBrowser(page: Page): Promise<void> {
  await page.route('**/api/config*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), browserPanelEnabled: true },
    });
  });
  await page.route('**/api/tenant/browser/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const event = pathname.endsWith('/stream') ? 'state' : 'activity';
    if (!pathname.endsWith('/stream') && !pathname.endsWith('/activity')) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    const data = {
      at: Date.now(),
      profiles: [{ ...profile, handoffProfile: 'personal', tabs: [], changedAt: null }],
    };
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    });
  });
}

async function createAgent(
  page: Page,
  token: string,
  name: string,
  subagents?: AgentDetail['subagents'],
): Promise<AgentDetail> {
  return requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Playwright verification of a helper that drives a browser.',
      instructions: 'Follow the deterministic end-to-end request exactly.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      subagents,
    },
  });
}

/** Sends a request whose voice hands a page to read to a helper, and leaves the turn running. */
async function delegateToHelper(page: Page, created: string[]): Promise<void> {
  const label = `helper-${Date.now().toString(36)}`;
  await serveLiveBrowser(page);
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const child = await createAgent(page, token, uniqueAgentName('E2E Browser Helper'));
  created.push(child.id);
  const parentName = uniqueAgentName('E2E Browser Voice');
  const parent = await createAgent(page, token, parentName, {
    enabled: true,
    allowSelf: false,
    agent_ids: [child.id],
  });
  created.push(parent.id);
  await selectAgentVoice(page, parentName);
  await closeMobileDrawer(page);
  const response = await sendMessage(page, `${HELPER_BROWSER_MARKER}${child.id}:${label}`);
  expect(response.ok()).toBeTruthy();
}

test.describe("a helper's browser work", () => {
  const created: string[] = [];

  test.afterEach(async ({ page }) => {
    for (const id of created.splice(0)) {
      await cleanupAgent(page, id);
    }
  });

  test('opens the panel on a computer, saying the step', async ({ page }) => {
    await delegateToHelper(page, created);
    await expect(page.getByTestId('browser-live-step')).toHaveText('Reading the page', {
      timeout: 15_000,
    });
    await expect(page.getByRole('tab', { name: /Personal/ })).toBeVisible();
    await expect(page.getByTestId('browser-strip')).toHaveCount(0);
  });

  test('raises the strip on a phone, never the sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await delegateToHelper(page, created);
    const strip = page.getByTestId('browser-strip');
    await expect(strip).toContainText('Reading the page', { timeout: 15_000 });
    await expect(page.getByTestId('browser-live-step')).toHaveCount(0);
  });
});
