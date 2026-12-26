const { logger } = require('@librechat/data-schemas');
const tenantEscalation = require('~/server/services/TenantEscalationClient');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: pairing and the relay").
 *
 * Closes a machine's waiting questions once it may no longer ask: disconnected, removed, or its questions switched off. Best effort, as
 * the machine's key is refused anyway and each question expires by itself.
 */
async function withdrawAsks(user, machineId) {
  if (process.env.TENANT_ESCALATION_ENABLED !== 'true') {
    return;
  }
  try {
    await tenantEscalation.machineAskClose(user, machineId);
  } catch (error) {
    logger.warn(`[machines] could not close the questions of a machine: ${error.message}`);
  }
}

module.exports = { withdrawAsks };
