const { logger } = require('@librechat/data-schemas');
const {
  getSafeErrorMetadata,
  resolveStrictAppConfig,
  getAppConfigOptionsFromUser,
  createStreamKeepaliveLoader,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
/* TENANT: a turn an app's question started keeps its own tool policy however often the config is read. */
const { askedConfig } = require('~/server/services/outside/askedPolicy');
/* TENANT: the person's own agents are listed for their request alone, on a copy of what is loaded. */
const { withOwnAgents } = require('~/server/services/ownAgentDoors');
/* TENANT: what the person's teams give them, read once for the request. */
const { holdTeamConnectors } = require('~/server/services/teamConnectors');

const configMiddleware = async (req, res, next) => {
  try {
    await holdTeamConnectors(req.user);
    req.config = await withOwnAgents(
      req,
      askedConfig(req, await getAppConfig(getAppConfigOptionsFromUser(req.user))),
    );

    next();
  } catch (error) {
    logger.error('Config middleware error:', {
      error: getSafeErrorMetadata(error),
      userRole: req.user?.role,
      path: req.path,
    });

    try {
      req.config = await withOwnAgents(
        req,
        askedConfig(req, await getAppConfig({ tenantId: req.user?.tenantId })),
      );
      next();
    } catch (fallbackError) {
      logger.error('Fallback config middleware error:', getSafeErrorMetadata(fallbackError));
      next(fallbackError);
    }
  }
};

/** The same resolution, without the fallback; `resolveStrictAppConfig` owns that choice. */
const strictConfigMiddleware = async (req, res, next) => {
  try {
    await holdTeamConnectors(req.user);
    req.config = await withOwnAgents(
      req,
      askedConfig(req, await resolveStrictAppConfig(getAppConfig, req.user)),
    );
    next();
  } catch (error) {
    logger.error('Strict config middleware error:', {
      error: getSafeErrorMetadata(error),
      userRole: req.user?.role,
      path: req.path,
    });
    next(error);
  }
};

module.exports = configMiddleware;
module.exports.strictConfigMiddleware = strictConfigMiddleware;
module.exports.loadStreamKeepaliveMs = createStreamKeepaliveLoader(getAppConfig);
