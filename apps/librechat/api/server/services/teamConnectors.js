/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("What a team is given").
 *
 * The connectors a request's person gets from their teams, held on `req.user` for the request: read from the live memberships
 * once, where a request is authenticated (`requireJwtAuth`, `configMiddleware`) or a person is loaded to act for them, so
 * every later judgement of the request (`canReachConnector`, the signed identity) is the same one. Leaving a team, its end
 * and an access that ran out count at the next request. Without teams nothing is read. When it cannot be read nothing is held,
 * and the person reaches what their role gives.
 */
const GIVEN = Symbol.for('vera.teamConnectors');
const NONE = new Set();

/** The names of the connectors `user`'s teams give them; empty where nothing was read. */
const teamConnectorsOf = (user) => user?.[GIVEN] ?? NONE;

/**
 * Reads them onto `user`, once. Answers nothing, at once, where there is nothing to read (no teams, or read already), so a
 * request without teams goes on as it always has; a promise otherwise.
 * @returns {Promise<void> | undefined}
 */
function holdTeamConnectors(user) {
  const userId = user?.id ?? user?._id;
  if (!userId || user[GIVEN] || !process.env.TENANT_ACCESS) {
    return;
  }
  const { teamsOn } = require('./tenantTeamPermissions');
  const { isOutsider } = require('./guestRole');
  if (!teamsOn(user) || isOutsider(user)) {
    return;
  }
  return read(user, String(userId));
}

async function read(user, userId) {
  try {
    const db = require('~/models');
    const gives = await db.listTeamGives(await db.getUserTeamIds(userId));
    user[GIVEN] = new Set(gives.filter(({ kind }) => kind === 'connector').map(({ ref }) => ref));
  } catch (error) {
    const { logger } = require('@librechat/data-schemas');
    logger.error(`[team connectors] could not be read: ${error?.message ?? error}`);
  }
}

/**
 * Takes back, as the head loads its configuration (its start, a live reload), what a team was given for a connector that is
 * gone or may no longer be given (`dropGives`). Judged only on a configuration with connectors, and only with teams on.
 *
 * The head an update checks beside the serving one (`api-next` in compose.yml, the one started with its scheduler off) takes
 * nothing back: what it loaded may never serve. The serving head does, when it is recreated after the switch.
 * @param {Record<string, unknown> | undefined} servers the connectors of the configuration that loaded, by name
 * @param {string[]} [added] those a live reload is about to add: nothing can have been given of them
 */
async function dropStaleTeamConnectors(servers, added = []) {
  if (!servers || Object.keys(servers).length === 0 || !process.env.TENANT_ACCESS) {
    return;
  }
  try {
    const { dropGives, isEnabled } = require('@librechat/api');
    /* Named: at a start this is work of no tenant, and where the database is the source of the settings it would get none. */
    const teams = require('./tenantAccess').tenantAccess(process.env.VERA_TENANT_ID)?.teams;
    if (!teams || isEnabled(process.env.SCHEDULES_DISABLED)) {
      return;
    }
    const { runAsInstallation } = require('@librechat/data-schemas');
    const db = require('~/models');
    await runAsInstallation(() =>
      dropGives(
        {
          findTeam: db.findTeam,
          listGivesOfKind: db.listGivesOfKind,
          takeFromTeam: db.takeFromTeam,
          recordAuditEntry: db.recordAuditEntry,
        },
        (name) =>
          Object.hasOwn(servers, name) &&
          !added.includes(name) &&
          !Object.hasOwn(teams.notGivable ?? {}, name),
      ),
    );
  } catch (error) {
    const { logger } = require('@librechat/data-schemas');
    logger.error(
      `[team connectors] what is gone could not be taken back: ${error?.message ?? error}`,
    );
  }
}

module.exports = { teamConnectorsOf, holdTeamConnectors, dropStaleTeamConnectors };
