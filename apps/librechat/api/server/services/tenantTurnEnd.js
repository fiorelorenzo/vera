/**
 * TENANT-ONLY. A turn that is over (finished, failed or stopped) is told to the browser broker, which closes the tabs
 * the turn's calls opened (`src/services/browser-broker/turn-tabs.mjs` in the vera repo). A helper still working in the
 * background keeps them: the turn its result starts ends too. Best effort: nothing here holds or fails a run, and a tab
 * left open costs nothing else.
 */
const { logger } = require('@librechat/data-schemas');
const { backgroundTaskRegistry } = require('@librechat/api');

/** Closing a turn's tabs reads each of them first. */
const TIMEOUT_MS = 30_000;

/** @param {{ conversationId: string, userId?: string }} turn */
async function endBrowserTurn({ conversationId, userId }) {
  const broker = (process.env.TENANT_BROWSER_BROKER_URL ?? '').trim().replace(/\/+$/, '');
  const key = process.env.BROWSER_GATE_KEY;
  if (!broker || !key || !conversationId) {
    return;
  }
  try {
    const working =
      userId != null &&
      backgroundTaskRegistry.list(userId, conversationId).some((task) => task.status === 'running');
    if (working) {
      return;
    }
    const response = await fetch(`${broker}/turn-ended`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-gate-key': key },
      body: JSON.stringify({ conversation: conversationId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(`[tenantTurnEnd] The browser broker answered ${response.status}`);
    }
  } catch (error) {
    logger.warn(`[tenantTurnEnd] Could not close the tabs of ${conversationId}`, error);
  }
}

module.exports = { endBrowserTurn };
