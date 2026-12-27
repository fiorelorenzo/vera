/**
 * TENANT-ONLY. A person's own API key in Settings, Account: added from the Add account button, a refusal said in words, the row once it is
 * on and once the permission is gone, and the removal. The Settings service's answers are stood in for in the browser; the key never leaves
 * the request that adds it. With `E2E_SHOTS_DIR` set, the screens are written there.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { chooseSettingsSection, NEW_CHAT_PATH } from './helpers';

const KEY = `sk-own-${'k'.repeat(24)}`;
const PROVIDER = { provider: 'anthropic', label: 'Anthropic', kind: 'anthropic' };
const VIEWS = [
  { name: 'desktop-light', theme: 'light' as const, viewport: { width: 1280, height: 860 } },
  { name: 'phone-dark', theme: 'dark' as const, viewport: { width: 390, height: 844 } },
];

type Stand = {
  mine: object[];
  holders?: string[];
  offered: object[];
  refuse: boolean;
  posted: unknown[];
};

async function standIn(page: Page, stand: Stand) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), ownKeysEnabled: true },
    });
  });
  await page.route('**/api/tenant/accounts**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.endsWith('/keys')) {
      stand.posted.push(request.postDataJSON());
      if (stand.refuse) {
        stand.refuse = false;
        return route.fulfill({
          status: 422,
          json: { ok: false, code: 'own_key_no_credit', message: 'no credit' },
        });
      }
      stand.mine = [{ ...PROVIDER, state: 'ok', addedAt: '2026-12-26T10:00:00.000Z' }];
      return route.fulfill({ json: { provider: PROVIDER.provider } });
    }
    if (request.method() === 'DELETE') {
      stand.mine = [];
      return route.fulfill({ json: { removed: true, provider: PROVIDER.provider } });
    }
    if (path.endsWith('/preferences')) {
      return route.fulfill({ json: { preferences: {} } });
    }
    return route.fulfill({
      json: {
        proxy: { state: 'off' },
        services: [],
        accounts: [],
        keys: {
          offered: stand.offered,
          mine: stand.mine,
          ...(stand.holders ? { holders: stand.holders } : {}),
        },
      },
    });
  });
}

async function shot(page: Page, view: string, name: string) {
  const dir = process.env.E2E_SHOTS_DIR;
  if (dir != null && dir !== '') {
    await page.screenshot({ path: `${dir}/${view}-${name}.png` });
  }
}

/** The person's own usage: part billed to the installation, part paid with their key. */
async function standInUsage(page: Page) {
  const sums = {
    tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0.9,
    subscriptionCostUsd: 0,
    ownKeyCostUsd: 0.55,
    billableCostUsd: 0.35,
    agentCostUsd: 0,
    agentSubscriptionCostUsd: 0,
    subscription: false,
    rows: 8,
  };
  await page.route(
    (url) => url.pathname === '/api/tenant/usage',
    (route) =>
      route.fulfill({
        json: {
          from: '2026-12-01T00:00:00.000Z',
          to: '2027-01-01T00:00:00.000Z',
          groupBy: new URL(route.request().url()).searchParams.get('groupBy') ?? 'model',
          scope: 'own',
          currency: 'USD',
          groups: [{ key: 'claude-sonnet-5', ...sums }],
          totals: sums,
        },
      }),
  );
}

async function openAccounts(page: Page) {
  await page.goto('/settings', { timeout: 15000 });
  const account = await chooseSettingsSection(page, 'Account');
  const accounts = account.getByTestId('accounts-panel');
  await accounts.scrollIntoViewIfNeeded();
  return accounts;
}

for (const view of VIEWS) {
  test(`a person adds their own API key and takes it away (${view.name})`, async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize(view.viewport);
    await page.emulateMedia({ colorScheme: view.theme });
    await page.addInitScript((theme) => localStorage.setItem('color-theme', theme), view.theme);
    const stand: Stand = { mine: [], offered: [PROVIDER], refuse: true, posted: [] };
    await standIn(page, stand);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const accounts = await openAccounts(page);
    await expect(accounts.getByText('No accounts yet')).toBeVisible();

    await accounts.getByRole('button', { name: 'Add account' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add account' });
    await dialog.getByText('Anthropic API key', { exact: true }).click();
    await shot(page, view.name, '1-pick');
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByLabel('Your Anthropic API key').fill(KEY);
    await dialog.getByRole('button', { name: 'Check and save' }).click();
    await expect(dialog.getByRole('alert')).toContainText('no credit or quota left');
    await shot(page, view.name, '2-refused');
    await dialog.getByRole('button', { name: 'Check and save' }).click();
    await expect(dialog.getByText('The key works and is saved.', { exact: false })).toBeVisible();
    await dialog.getByRole('button', { name: 'Done' }).click();

    const row = accounts.getByTestId('own-key-row');
    await expect(row).toContainText('your chats on these models are paid with it');
    await row.scrollIntoViewIfNeeded();
    await shot(page, view.name, '3-on');
    expect(stand.posted).toEqual([
      { provider: 'anthropic', key: KEY },
      { provider: 'anthropic', key: KEY },
    ]);
    await expect(page.getByText(KEY)).toHaveCount(0);

    await row.getByRole('button', { name: 'Remove Anthropic API key' }).click();
    await page.getByRole('button', { name: 'Remove key' }).click();
    await expect(accounts.getByTestId('own-key-row')).toHaveCount(0);
    /* Removing reads the configuration again: a request still on its way as the page closes is not a failure. */
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`a key that is switched off says so, and an administrator sees only who has one (${view.name})`, async ({
    page,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize(view.viewport);
    await page.emulateMedia({ colorScheme: view.theme });
    await page.addInitScript((theme) => localStorage.setItem('color-theme', theme), view.theme);
    const off = {
      ...PROVIDER,
      state: 'off',
      reason: 'permission',
      addedAt: '2026-12-01T10:00:00.000Z',
    };
    await standIn(page, {
      mine: [off],
      offered: [],
      holders: ['bea@example.com'],
      refuse: false,
      posted: [],
    });
    await standInUsage(page);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const accounts = await openAccounts(page);
    await expect(accounts.getByTestId('own-key-row')).toContainText('Switched off');
    await expect(accounts.getByTestId('key-holders')).toHaveText(
      'Others with an API key of their own: bea@example.com.',
    );
    await accounts.getByTestId('key-holders').scrollIntoViewIfNeeded();
    await shot(page, view.name, '4-off-admin');
    const totals = page.getByTestId('usage-totals');
    await expect(totals).toContainText('on own API keys');
    await totals.scrollIntoViewIfNeeded();
    await shot(page, view.name, '5-usage');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}
