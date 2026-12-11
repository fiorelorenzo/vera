import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Below `sm` upstream runs the composer full-bleed, flush with the screen. This head insets it by the form's
 * `px-5` on both sides (`ChatForm.tsx`, a tenant-only decision: flush read as unfinished on a phone) and keeps
 * the bottom a fixed 0.75rem above the screen's floor. What the spec guards is that the two sides are inset the same and by no more than that: the
 * composer once reserved the message column's scrollbar band on its trailing edge, so the surface stopped
 * shorter on that side, and it carried a band of padding under its action row.
 */

const COMPOSER = '[data-testid="composer-surface"]';
/** `px-5` of the composer's form. */
const SIDE_INSET = 20;
/** What `.pwa-bottom-inset` (`mobile.css`) keeps under the surface to clear a browser toolbar or a gesture bar: 0.75rem. */
const BOTTOM_CLEARANCE = 12;
/** The spec declares the viewport it describes rather than depending on a
 *  runner's project matrix: the repository's own mock config has a single
 *  Desktop Chrome project, where a width-gated mobile assertion would skip and
 *  report nothing. */
test.use({ viewport: { width: 390, height: 844 } });

test.describe('mobile composer', () => {
  test('the composer is inset evenly from the screen edges @scenario:mobile-composer-reaches-screen-edges', async ({
    page,
  }) => {
    const width = page.viewportSize()?.width ?? 0;
    expect(width).toBeLessThan(640);

    await page.goto('/c/new', { timeout: 10000 });
    await expect(page.locator(COMPOSER)).toBeVisible();

    const edges = await measureEdges(page);
    expect(edges.left).toBeCloseTo(SIDE_INSET, 0);
    expect(edges.right).toBeCloseTo(edges.viewportWidth - SIDE_INSET, 0);
    /** The action row is the last thing in the surface: no empty band under it. */
    expect(edges.surfaceBottom - edges.actionRowBottom).toBeLessThanOrEqual(2);
    expect(edges.viewportHeight - edges.surfaceBottom).toBeLessThanOrEqual(BOTTOM_CLEARANCE + 2);
  });
});

async function measureEdges(page: Page) {
  return page.evaluate((selector) => {
    const surface = document.querySelector(selector);
    if (!surface) {
      throw new Error(`${selector} is not rendered`);
    }
    const actionRow = surface.lastElementChild;
    if (!actionRow) {
      throw new Error('the composer surface has no action row');
    }
    const surfaceRect = surface.getBoundingClientRect();
    return {
      left: Math.round(surfaceRect.left),
      right: Math.round(surfaceRect.right),
      surfaceBottom: Math.round(surfaceRect.bottom),
      actionRowBottom: Math.round(actionRow.getBoundingClientRect().bottom),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  }, COMPOSER);
}
