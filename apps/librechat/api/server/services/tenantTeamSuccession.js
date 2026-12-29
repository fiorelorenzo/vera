/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The teams of somebody being erased: one they alone owned passes to its longest-standing administrator, else member, whose
 * account can own it (not ended, not a guest's, not being erased too), who is told by mail. With nobody left, what the team
 * owns goes the way of the erased person's and the team closes.
 *
 * A project the team owns keeps `user`, whom it came from: when they leave the team or are erased it passes to whoever runs
 * the team, in the same order, and never to the installation's owner.
 */
const { logger, teamPermissions, installationWork } = require('@librechat/data-schemas');
const { createTeamHoldings } = require('@librechat/api');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isGuest } = require('~/server/services/guestRole');
const db = require('~/models');

/** Required when asked: the erasure loads this file, and it asks the erasure who else is being erased. */
const beingErased = () => require('~/server/services/tenantErasure').erasingAddresses();
const accountMail = () => require('~/server/services/tenantAccountMail').defaultAccountMail();

/** Those of `userIds` who can own a team or what it owns, and their addresses. */
async function ableAmong(userIds, erasing) {
  const [accounts, going] = await Promise.all([
    /* Other people's accounts, read for who may take over: asked by a member's page too. */
    installationWork('directory', () =>
      db.findUsers({ _id: { $in: userIds } }, 'email role accessEndedAt guestExpiresAt'),
    ),
    erasing(),
  ]);
  return accounts.filter(
    (account) =>
      !isGuest(account) && !isAccessEnded(account) && !going.has(account.email?.toLowerCase()),
  );
}

/**
 * Passes to another what came to a team from `userId`, who is no longer in it or is being erased: to whoever runs it, in the
 * order its ownership passes (owner, administrator, a role with `settings`, longest standing), else to anybody left in it,
 * and with nobody left the project goes with them.
 */
async function handOnProjects(teamId, userId, { erasing = beingErased } = {}) {
  if (!(await db.findTeamsOfProjectsFrom(userId)).includes(teamId)) {
    return 0;
  }
  const others = (await db.listTeamMembers(teamId)).filter(
    (member) => String(member.userId) !== userId,
  );
  const [team, able] = await Promise.all([
    db.findTeam(teamId),
    ableAmong(
      others.map((member) => String(member.userId)),
      erasing,
    ),
  ]);
  const can = new Set(able.map((account) => String(account._id)));
  const rank = (member) => {
    if (member.roles.includes('owner')) {
      return 0;
    }
    if (member.roles.includes('administrator')) {
      return 1;
    }
    return teamPermissions(team?.roles, member.roles).includes('settings') ? 2 : 3;
  };
  const usable = others.filter((member) => can.has(String(member.userId)));
  /* Sorted by joining already, and the sort keeps that within a rank. */
  const [heir] = [...(usable.length > 0 ? usable : others)].sort((a, b) => rank(a) - rank(b));
  return db.handOnTeamProjects(teamId, userId, heir ? String(heir.userId) : null);
}

/** Before the erasure takes their account: everything a team owns that came from them passes on. */
async function handOnProjectsOf(userId, deps) {
  for (const teamId of await db.findTeamsOfProjectsFrom(userId)) {
    await handOnProjects(teamId, userId, deps);
  }
}

/**
 * @param {string} userId the account being erased
 * @param {{ erasing?: () => Promise<Set<string>>, mail?: () => { teamHandedOn: (email: string, team: string) => Promise<unknown> } }} [deps]
 */
async function handOnTeams(userId, { erasing = beingErased, mail = accountMail } = {}) {
  const addresses = new Map();
  const handed = await db.handOnTeamsOf(userId, {
    eligible: async (userIds) => {
      const able = await ableAmong(userIds, erasing);
      for (const account of able) {
        addresses.set(String(account._id), account.email);
      }
      return able.map((account) => String(account._id));
    },
    closing: async (teamId) => {
      for (const holding of createTeamHoldings(db)) {
        await holding.move(teamId, null, userId);
      }
    },
  });
  for (const { teamId, name, heirId } of handed) {
    if (heirId != null) {
      logger.info(`[tenant/teams] team ${teamId} passed to account ${heirId}`);
      await mail().teamHandedOn(addresses.get(heirId), name);
    }
  }
  return handed;
}

module.exports = { handOnTeams, handOnProjects, handOnProjectsOf };
