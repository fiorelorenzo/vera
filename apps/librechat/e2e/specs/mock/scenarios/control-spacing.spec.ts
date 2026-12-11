import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ThemeDefinition } from '../../../../packages/data-provider/src/themes/types';
import { clickHouseTheme } from '../../../../packages/client/src/theme/themes/clickhouse';
import { NEW_CHAT_PATH, messagesView, sendMessageAndWaitForCompletion } from '../helpers';
import { probeStyle } from './style.helpers';

/**
 * Theme-sized controls read their inline padding and icon-to-label gap from control roles, apart
 * from the shared spacing that also pads message bubbles and the composer's send button. The
 * control roles are read through a probe, since the head draws no `size="theme"` control of its own.
 */
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1280, height: 800 } });

/** A definition from before the control roles, which named only the shared spacing. */
const legacySpacingTheme: ThemeDefinition = {
  version: 1,
  name: 'legacy-spacing-reference',
  modes: {
    light: { appearance: { spaceNormal: '0.5rem', spaceCompact: '0.25rem' } },
    dark: { appearance: { spaceNormal: '0.5rem', spaceCompact: '0.25rem' } },
  },
};

async function storeDefinition(page: Page, definition: ThemeDefinition | null) {
  await page.addInitScript((stored) => {
    localStorage.removeItem('theme-colors');
    localStorage.removeItem('theme-name');
    if (stored === null) {
      localStorage.removeItem('theme-definition');
      localStorage.removeItem('theme-source');
      return;
    }
    localStorage.setItem('theme-definition', JSON.stringify(stored));
    localStorage.setItem('theme-source', 'definition');
  }, definition);
}

/** Sends one message, so the exchange renders a message bubble padded by the shared spacing. */
async function sendProbe(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await sendMessageAndWaitForCompletion(page, 'Control spacing probe');
}

/** The sent message's bubble, the one element padded by `px-theme-normal`. */
const bubblePadding = (page: Page) =>
  messagesView(page)
    .locator('.px-theme-normal')
    .first()
    .evaluate((node: HTMLElement) => getComputedStyle(node).paddingLeft);

test.describe('theme control spacing', () => {
  test('theme-sized controls keep 12px padding and a 6px gap without a theme @scenario:theme-controls-keep-default-spacing', async ({
    page,
  }) => {
    await storeDefinition(page, null);
    await sendProbe(page);

    expect(await probeStyle(page, 'px-theme-control-x', 'padding-left')).toBe('12px');
    expect(await probeStyle(page, 'gap-theme-control-gap', 'column-gap')).toBe('6px');
    expect(await bubblePadding(page)).toBe('12px');
  });

  test('ClickHouse controls take Click UI button padding and gap while message spacing stays @scenario:clickhouse-controls-take-click-ui-spacing', async ({
    page,
  }) => {
    await storeDefinition(page, clickHouseTheme);
    await sendProbe(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'clickhouse');

    /** `button.basic.space.x` and `button.basic.space.gap`. */
    expect(await probeStyle(page, 'px-theme-control-x', 'padding-left')).toBe('16px');
    expect(await probeStyle(page, 'gap-theme-control-gap', 'column-gap')).toBe('8px');
    /** Message bubbles keep `spaceNormal`, which Click UI's `spaces.3` matches, and the compact
     *  spacing takes `spaces.2`. */
    expect(await bubblePadding(page)).toBe('12px');
    expect(await probeStyle(page, 'p-theme-compact', 'padding-top')).toBe('8px');
  });

  test('a theme naming only the shared spacing keeps its controls on it @scenario:legacy-space-theme-keeps-control-spacing', async ({
    page,
  }) => {
    await storeDefinition(page, legacySpacingTheme);
    await sendProbe(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'legacy-spacing-reference');

    expect(await probeStyle(page, 'px-theme-control-x', 'padding-left')).toBe('8px');
    expect(await probeStyle(page, 'gap-theme-control-gap', 'column-gap')).toBe('4px');
    expect(await bubblePadding(page)).toBe('8px');
  });
});
