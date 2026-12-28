const { installationWork } = require('@librechat/data-schemas');

/**
 * TENANT-ONLY. Mounted behind an administrator's capability check: what runs after it reads and writes other people's records,
 * and says why (docs/develop/identity.md, "One door to another person's record").
 */
const asAdministration = (_req, _res, next) =>
  installationWork('administration', async () => next());

module.exports = asAdministration;
