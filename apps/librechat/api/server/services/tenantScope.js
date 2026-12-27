/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Keeping tenants apart").
 *
 * The tenant in the head's own records. A signed-in request is in its account's tenant; everything no request stands behind (the
 * startup, every timed job) runs in the installation's, whose settings it applies (`server/index.js`).
 */
const mongoose = require('mongoose');
const { logger, installationTenantId, applyTenantIsolation } = require('@librechat/data-schemas');
const { stampTenant } = require('../../../config/tenant-stamp');

/**
 * A schema of Vera's own, kept in its tenant as LibreChat's models are: it names one, and the isolation plugin keeps every query
 * of its model in it.
 */
function tenantSchema(definition, options) {
  const schema = new mongoose.Schema(
    { ...definition, tenantId: { type: String, index: true } },
    options,
  );
  applyTenantIsolation(schema);
  return schema;
}

/**
 * Gives the installation's tenant to every record that has none, before the head writes anything: what a release from before
 * isolation left, a restored backup, or a head of that release still running during an update (`config/tenant-stamp.js`).
 */
async function stampInstallationRecords() {
  const tenantId = installationTenantId();
  if (!tenantId) {
    return;
  }
  const { stamped, refused, removed } = await stampTenant(mongoose.connection.db, tenantId);
  const count = Object.values(stamped).reduce((sum, each) => sum + each, 0);
  if (count > 0) {
    logger.info(`[tenant] gave ${count} records of before their tenant`, stamped);
  }
  if (Object.keys(removed).length > 0) {
    logger.info('[tenant] removed records written twice that Vera makes again', removed);
  }
  if (Object.keys(refused).length > 0) {
    const said = Object.entries(refused).map(([name, count]) => `${name} ${count}`);
    logger.warn(
      `[tenant] records stay without a tenant, hidden from their owner, since a unique index holds each both ways: ${said.join(', ')}`,
    );
  }
}

module.exports = { tenantSchema, stampInstallationRecords };
