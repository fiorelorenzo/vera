/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The head's wiring of the one writer of grants to teams (packages/api `tenant/teamShares.ts`), and how the permissions route hands
 * it what concerns a team.
 */
const { createTeamShares, TeamShareError } = require('@librechat/api');
const mongoose = require('mongoose');
const { logger, installationWork } = require('@librechat/data-schemas');
const { PrincipalType, ResourceType } = require('librechat-data-provider');
const { canShareChats, homeTeamName } = require('~/server/services/tenantAccess');
const { teamsOn } = require('~/server/services/tenantTeamPermissions');
const { rememberShared } = require('~/server/services/tenantErasureRecords');
const db = require('~/models');

const succession = require('~/server/services/tenantTeamSuccession');

/** The name of who a project taken out of `teamId` by `takerId` would go back to; never an address. */
async function returnsTo(projectId, teamId, takerId) {
  const record = await db.projectTeam(projectId);
  if (!record) {
    return '';
  }
  const mayReturn = await succession.mayReturnTo(teamId)(record.user);
  const [account] = await installationWork('directory', () =>
    db.findUsers({ _id: mayReturn ? record.user : takerId }, 'name username'),
  );
  return (
    [account?.name, account?.username].find((value) => value?.trim() && !value.includes('@')) ?? ''
  );
}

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
  takeProjectFromTeam: (...args) => succession.takeOut(...args),
  returnsTo: (...args) => returnsTo(...args),
  projectTeam: (...args) => db.projectTeam(...args),
  findEntriesByResource: (...args) => db.findEntriesByResource(...args),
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
 * Where the owning team is taken away, that is the whole change: with anything else in the same save, the take-out would undo
 * the rest or leave it half done. Asked once everything in the request has been allowed, so it says nothing to anybody else.
 */
async function ownerNotAlone(req) {
  const { resourceType, resourceId } = req.params;
  const { updated, removed, public: isPublic } = req.body ?? {};
  /* With teams off too: a take-out ends every other grant then as well. */
  if (resourceType !== ResourceType.PROJECT || !Array.isArray(removed)) {
    return false;
  }
  const others =
    removed.length > 1 || (Array.isArray(updated) && updated.length > 0) || isPublic !== undefined;
  const teams = removed.filter(isTeam).map(({ id }) => String(id).toLowerCase());
  if (!others || teams.length === 0 || !/^[0-9a-f]{24}$/i.test(resourceId)) {
    return false;
  }
  const record = await db.projectTeam(resourceId);
  return record?.teamId != null && teams.includes(record.teamId);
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
    if (await ownerNotAlone(req)) {
      return res.status(400).json({ code: 'team_one_step', message: 'team_one_step' });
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

/**
 * What the owner's panel needs of the team that owns a project. With teams on, a give that stopped after its grant is finished
 * first; with them off only the owning team is said, and only where the list names a team at all.
 */
async function projectTeamView(req, projectId, namesATeam) {
  const on = teamsOn(req.user);
  if ((!on && !namesATeam) || !/^[0-9a-f]{24}$/i.test(projectId)) {
    return undefined;
  }
  let record = await db.projectTeam(projectId);
  if (on && record && !record.teamId) {
    const entries = await db.findEntriesByResource(
      ResourceType.PROJECT,
      new mongoose.Types.ObjectId(projectId),
    );
    for (const entry of entries.filter((each) => each.principalType === PrincipalType.TEAM)) {
      await teamShares.finishGive({
        req,
        resourceType: ResourceType.PROJECT,
        resourceId: projectId,
        teamId: String(entry.principalId),
      });
    }
    record = await db.projectTeam(projectId);
  }
  if (!record) {
    return undefined;
  }
  if (!record.teamId) {
    return on ? { detaches: await db.givingDetaches(projectId) } : undefined;
  }
  const team = await db.findTeam(record.teamId);
  return {
    owning: {
      id: record.teamId,
      name: team?.name ?? '',
      returnsTo: await returnsTo(projectId, record.teamId, req.user.id),
    },
    detaches: false,
  };
}

module.exports = {
  teamShares,
  splitTeams,
  takeBackFromTeams,
  takeableTeams,
  returnsTo,
  ownerNotAlone,
  projectTeamView,
};
