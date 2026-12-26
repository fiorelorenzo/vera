/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Notices".
 *
 * Tells a person, on their devices, about an app of theirs: that it can now get in, that it still tries after it was closed, or
 * that it calls far more than it does. The head says which, the escalation service words the notification (`connection-route.mjs`).
 * Whether it was already told is on the access's record (`access.js`). Best effort: nothing here holds or fails a call.
 */
const { logger } = require('@librechat/data-schemas');
const { reportOutside } = require('~/server/services/TenantEscalationClient');
const db = require('~/models');
const { KNOWN } = require('./apps');

/** `kind` is `connected`, `trying` or `unusual`; `record` is the access's. */
/**
 * The name as a push shows it: of an app Vera does not know the publisher comes first, since its claim is its own words and a
 * notification shows only the start.
 */
function pushName(clientId, name) {
  if (!clientId || KNOWN.has(clientId) || !URL.canParse(clientId)) {
    return name;
  }
  const publisher = new URL(clientId).host;
  const claim = name.endsWith(` (${publisher})`) ? name.slice(0, -publisher.length - 3) : '';
  return claim ? `${publisher} (${claim})` : publisher;
}

async function tell(kind, { userId, grantId, name, clientId }) {
  /** A head with no key to the service has none to push through. */
  if (!process.env.BROWSER_GATE_KEY) {
    return;
  }
  try {
    const user = await db.getUserById(userId, '_id email role');
    if (user != null) {
      await reportOutside(
        { ...user, id: userId },
        { kind, name: pushName(clientId, name), id: grantId },
      );
    }
  } catch (error) {
    logger.warn(`[outside] a notice could not be sent: ${error.message}`);
  }
}

module.exports = { pushName, tell };
