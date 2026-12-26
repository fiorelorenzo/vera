/**
 * TENANT-ONLY. A turn that is over (finished, failed or stopped) is told to the browser broker, which closes the tabs
 * the turn's calls opened (`src/services/browser-broker/turn-tabs.mjs` in the vera repo). Only a conversation that called
 * a browser is told of. A helper still working in the background keeps the tabs: the turn its result starts ends too.
 * Best effort: nothing here holds or fails a run, and a tab left open costs nothing else.
 */
const { logger, getTenantId, SYSTEM_TENANT_ID } = require('@librechat/data-schemas');
const {
  backgroundTaskRegistry,
  markBrowserConversation,
  takeBrowserConversation,
} = require('@librechat/api');
const db = require('~/models');

/** Closing a turn's tabs reads each of them first. */
const TIMEOUT_MS = 30_000;

/** Whether a background tool or a detached subagent of the conversation is still running. */
async function stillWorking(userId, conversationId) {
  if (userId == null) {
    return false;
  }
  if (
    backgroundTaskRegistry.list(userId, conversationId).some((task) => task.status === 'running')
  ) {
    return true;
  }
  const tenantId = getTenantId();
  const leases = await db.listActiveSubagentThreadLeases({
    user: userId,
    now: new Date(),
    ...(tenantId == null || tenantId === SYSTEM_TENANT_ID ? {} : { tenantId }),
  });
  return leases.some((lease) => lease.parentConversationId === conversationId);
}

/** @param {{ conversationId: string, userId?: string }} turn */
async function endBrowserTurn({ conversationId, userId }) {
  const broker = (process.env.TENANT_BROWSER_BROKER_URL ?? '').trim().replace(/\/+$/, '');
  const key = process.env.BROWSER_GATE_KEY;
  if (!broker || !key || !conversationId || !takeBrowserConversation(conversationId)) {
    return;
  }
  let pending = true;
  try {
    if (await stillWorking(userId, conversationId)) {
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
      return;
    }
    pending = (await response.json()).pending === true;
  } catch (error) {
    logger.warn(`[tenantTurnEnd] Could not close the tabs of ${conversationId}`, error);
  } finally {
    if (pending) {
      markBrowserConversation(conversationId);
    }
  }
}

module.exports = { endBrowserTurn };
