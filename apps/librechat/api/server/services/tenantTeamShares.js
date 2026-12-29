/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The head's wiring of the one writer of grants to teams (packages/api `tenant/teamShares.ts`), and how the permissions route hands
 * it what concerns a team.
 */
const { createTeamShares, TeamShareError } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { PrincipalType, ResourceType } = require('librechat-data-provider');
const { canShareChats, homeTeamName } = require('~/server/services/tenantAccess');
const { teamsOn } = require('~/server/services/tenantTeamPermissions');
const { rememberShared } = require('~/server/services/tenantErasureRecords');
const db = require('~/models');

const teamShares = createTeamShares({
  teamsOn,
  maySharing: canShareChats,
  homeName: (user) => homeTeamName(user.tenantId),
  noteSharedProject: (projectId) => rememberShared([projectId]),
  findTeam: (...args) => db.findTeam(...args),
  findMembership: (...args) => db.findMembership(...args),
  findMembershipsOfUser: (...args) => db.findMembershipsOfUser(...args),
  findRoleByIdentifier: (...args) => db.findRoleByIdentifier(...args),
  findEntriesByPrincipalsAndResource: (...args) => db.findEntriesByPrincipalsAndResource(...args),
  grantPermission: (...args) => db.grantPermission(...args),
  deleteAclEntries: (...args) => db.deleteAclEntries(...args),
  getChatProject: (...args) => db.getChatProject(...args),
  findSharedLinkById: (...args) => db.findSharedLinkById(...args),
  giveProjectToTeam: (...args) => db.giveProjectToTeam(...args),
  takeProjectFromTeam: (...args) => db.takeProjectFromTeam(...args),
  recordAuditEntry: (...args) => db.recordAuditEntry(...args),
});

const isTeam = (principal) => principal?.type === PrincipalType.TEAM;

/** A list of principals as `[those that are teams, the rest]`. */
const splitTeams = (principals) => {
  const list = Array.isArray(principals) ? principals : [];
  return [list.filter(isTeam), list.filter((principal) => !isTeam(principal))];
};

/** A write of a project's or a shared chat's grants that does nothing but take it back from teams. */
function onlyTakesBackFromTeams(req) {
  const { updated, removed, public: isPublic, publicAccessRoleId } = req.body ?? {};
  return (
    (req.params.resourceType === ResourceType.PROJECT ||
      req.params.resourceType === ResourceType.SHARED_LINK) &&
    !(Array.isArray(updated) && updated.length > 0) &&
    isPublic === undefined &&
    !publicAccessRoleId &&
    Array.isArray(removed) &&
    removed.length > 0 &&
    removed.every(isTeam)
  );
}

/**
 * The express middleware ahead of the permissions write's own gates: a request that only takes a thing back from teams is the
 * writer's to judge (its owner, or a member with `content.take`) and is answered here; anything else goes on.
 * @param {import('express').RequestHandler} afterwards what follows any change of these grants
 */
const takeBackFromTeams = (afterwards) => async (req, res, next) => {
  if (!onlyTakesBackFromTeams(req)) {
    return next();
  }
  const { resourceType, resourceId } = req.params;
  const shares = req.body.removed.map(({ id }) => ({ req, resourceType, resourceId, teamId: id }));
  try {
    /* All asked before any is removed. */
    for (const share of shares) {
      await teamShares.checkRemoval(share);
    }
    afterwards(req, res, () => {});
    for (const share of shares) {
      await teamShares.removeFromTeam(share);
    }
    return res.json({ message: 'Permissions updated successfully', results: { principals: [] } });
  } catch (error) {
    if (error instanceof TeamShareError) {
      return res.status(error.statusCode).json({ code: error.code, message: error.code });
    }
    logger.error(`[permissions] not taken back from a team: ${error.message}`);
    return res.status(500).json({ error: 'Failed to update permissions' });
  }
};

/** `GET /api/permissions/:resourceType/:resourceId/teams`: the teams the asker may take this thing out of. */
const takeableTeams = async (req, res) => {
  try {
    const { resourceType, resourceId } = req.params;
    return res.json({ teams: await teamShares.takeableFrom(req, resourceType, resourceId) });
  } catch (error) {
    logger.error(`[permissions] the teams of a member not read: ${error.message}`);
    return res.status(500).json({ error: 'Failed to read the teams' });
  }
};

module.exports = { teamShares, splitTeams, takeBackFromTeams, takeableTeams };
