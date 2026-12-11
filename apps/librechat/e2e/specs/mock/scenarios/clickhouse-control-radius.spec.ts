import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { clickHouseTheme } from '../../../../packages/client/src/theme/themes/clickhouse';
import { NEW_CHAT_PATH, openDeviceSettingsTab } from '../helpers';
import { probeStyle } from './style.helpers';

/**
 * Controls take the theme's control radius, not a surface-sized step of the radius scale. Under
 * the ClickHouse theme `rounded-xl` is Click UI's dialog step (8px) while its controls are drawn at
 * `radii.1` (4px); in the default theme both are 12px, so the default look does not move. Every
 * expectation is resolved by the browser from a probe carrying the role, never written down here.
 */
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1280, height: 800 } });

const THEME_PARAM = 'e2eTheme';

/**
 * One init script per page: Playwright does not order several, so the theme a navigation wants
 * rides in its URL (`?e2eTheme=clickhouse`) and the script stores that definition or clears it.
 */
async function installThemeBridge(page: Page) {
  await page.addInitScript(
    ([param, definition]) => {
      const wanted = new URL(location.href).searchParams.get(param);
      if (wanted === null) {
        return;
      }
      localStorage.removeItem('theme-colors');
      localStorage.removeItem('theme-name');
      if (wanted === 'clickhouse') {
        localStorage.setItem('theme-definition', JSON.stringify(definition));
        localStorage.setItem('theme-source', 'definition');
      } else {
        localStorage.removeItem('theme-definition');
        localStorage.removeItem('theme-source');
      }
    },
    [THEME_PARAM, clickHouseTheme] as const,
  );
}

type ThemeChoice = 'clickhouse' | 'default';

const radius = (locator: Locator) =>
  locator.evaluate((node) => getComputedStyle(node).borderTopLeftRadius);

async function openGeneralSettings(page: Page, theme: ThemeChoice): Promise<Locator> {
  await page.goto(`${NEW_CHAT_PATH}?${THEME_PARAM}=${theme}`, { timeout: 15000 });
  await openDeviceSettingsTab(page, 'General');
  return page.getByTestId('person-device');
}

async function settingsControlRadii(page: Page, theme: ThemeChoice) {
  const device = await openGeneralSettings(page, theme);
  const select = device.getByRole('combobox').first();
  await expect(select).toBeVisible();
  /** The page's tabs are underlined, with no corners to take a radius, so the select is the control read. */
  return { select: await radius(select) };
}

test.describe('control radius', () => {
  test('settings selects take the ClickHouse control radius @scenario:clickhouse-settings-controls-take-control-radius', async ({
    page,
  }) => {
    await installThemeBridge(page);

    const radii = await settingsControlRadii(page, 'clickhouse');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'clickhouse');
    const control = await probeStyle(page, 'rounded-theme-control', 'border-top-left-radius');
    const dialogStep = await probeStyle(page, 'rounded-xl', 'border-top-left-radius');

    /** `border.radii.1`, and not the dialog step these controls used to borrow. */
    expect(control).toBe('4px');
    expect(dialogStep).not.toBe(control);
    expect(radii).toEqual({ select: control });
  });

  test('the default theme keeps its settings control corners @scenario:default-theme-settings-controls-keep-radius', async ({
    page,
  }) => {
    await installThemeBridge(page);

    const radii = await settingsControlRadii(page, 'default');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'clickhouse');
    const previous = await probeStyle(page, 'rounded-xl', 'border-top-left-radius');

    expect(previous).toBe('12px');
    expect(radii).toEqual({ select: previous });
  });
});
