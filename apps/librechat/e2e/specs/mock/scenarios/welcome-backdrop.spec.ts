import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { clickHouseTheme } from '../../../../packages/client/src/theme/themes/clickhouse';
import { NEW_CHAT_PATH, mockReply, sendMessage } from '../helpers';

/**
 * The welcome screen's backdrop is a theme's to ask for and the build's to provide. The
 * composer band on the welcome screen is transparent so a backdrop can show through it,
 * which must leave a theme without one looking as it did; a theme that asks for a backdrop
 * this build does not register keeps the plain surface.
 */
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 1280, height: 800 } });

const COMPOSER = '#prompt-textarea';
const BAND = '[data-composer-band]';

type ThemeChoice = 'clickhouse' | 'default';

/** Seeds the theme before the app reads it. */
async function openWelcome(page: Page, theme: ThemeChoice) {
  const mode = test.info().project.use.colorScheme === 'dark' ? 'dark' : 'light';
  await page.addInitScript(
    ({ definition, theme, mode }) => {
      localStorage.setItem('color-theme', mode);
      localStorage.removeItem('theme-colors');
      localStorage.removeItem('theme-name');
      if (theme === 'clickhouse') {
        localStorage.setItem('theme-definition', JSON.stringify(definition));
        localStorage.setItem('theme-source', 'definition');
      } else {
        localStorage.removeItem('theme-definition');
        localStorage.removeItem('theme-source');
      }
    },
    { definition: clickHouseTheme, theme, mode },
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.locator(COMPOSER)).toBeVisible({ timeout: 30000 });
}

/** The colour that shows behind the band: its own background, else the nearest ancestor's. */
function surfaceBehindBand(page: Page) {
  return page.locator(BAND).evaluate((band) => {
    for (let node: Element | null = band; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') {
        return color;
      }
    }
    return getComputedStyle(document.body).backgroundColor;
  });
}

/** The band is transparent on the welcome screen, and what shows through it is the
 * surface the conversation's own band paints. */
async function expectBandKeepsTheSurface(page: Page, theme: ThemeChoice) {
  await openWelcome(page, theme);
  await expect(page.locator(BAND)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const onWelcome = await surfaceBehindBand(page);

  await sendMessage(page, `Backdrop surface check ${theme}`);
  await expect(mockReply(page)).toBeVisible({ timeout: 30000 });
  await expect.poll(() => surfaceBehindBand(page)).toBe(onWelcome);
}

test.describe('welcome backdrop', () => {
  test('the welcome composer sits on the surface a conversation paints @scenario:welcome-band-keeps-the-page-surface', async ({
    page,
  }) => {
    await expectBandKeepsTheSurface(page, 'default');
  });

  test('the welcome composer sits on the ClickHouse surface a conversation paints @scenario:welcome-band-keeps-the-clickhouse-surface', async ({
    page,
  }) => {
    await expectBandKeepsTheSurface(page, 'clickhouse');
  });

  test('a theme asking for a backdrop the build does not register keeps the plain surface @scenario:unregistered-backdrop-keeps-the-plain-surface', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openWelcome(page, 'clickhouse');
    expect(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--theme-welcome-backdrop')
          .trim(),
      ),
    ).toBe('dots');
    await expect(page.locator('main canvas')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
