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

/** Those of `userIds` whose account is there and is not being erased: who a team waits for, able to own it or not. */
async function stayingAmong(userIds, erasing) {
  const [accounts, going] = await Promise.all([
    installationWork('directory', () => db.findUsers({ _id: { $in: userIds } }, 'email')),
    erasing(),
  ]);
  const staying = new Set(
    accounts
      .filter((account) => !going.has(account.email?.toLowerCase()))
      .map((account) => String(account._id)),
  );
  return userIds.filter((id) => staying.has(id));
}

/**
 * Whether a project leaving `teamId` may be `userId`'s own again: they are in it still, and their account can own it (not
 * ended, not being erased, not a guest's or a person account).
 */
const mayReturnTo =
  (teamId, { erasing = beingErased } = {}) =>
  async (userId) =>
    (await db.findMembership(teamId, userId)) != null &&
    (await ableAmong([userId], erasing)).length > 0;

/** What a team's holdings are, with this head's judgement of who may have a thing back. */
const holdings = (rules) =>
  createTeamHoldings({
    countTeamProjects: db.countTeamProjects,
    releaseTeamProjects: (teamId, toUserId) =>
      db.releaseTeamProjects(teamId, toUserId, mayReturnTo(teamId, rules)),
  });

/** Takes a project out of the team that owns it: private to whom it came from where they may have it, else to the taker. */
const takeOut = (projectId, teamId, takerId) =>
  db.takeProjectFromTeam(projectId, teamId, takerId, mayReturnTo(teamId));

/**
 * Passes to another what came to a team from `userId`, who is leaving it or is being erased: to whoever runs it, in the order
 * its ownership passes (owner, administrator, a role with `settings`, longest standing), among those who can own it. With
 * nobody who can, it waits with the team for one of the others. With nobody left at all, only an erasure (`removes`) takes it
 * with them: after a leave or a removal it stays the team's as it was.
 */
async function handOnProjects(teamId, userId, { erasing = beingErased, removes = false } = {}) {
  if (!(await db.findTeamsOfProjectsFrom(userId)).includes(teamId)) {
    return 0;
  }
  const others = (await db.listTeamMembers(teamId)).filter(
    (member) => String(member.userId) !== userId,
  );
  const ids = others.map((member) => String(member.userId));
  const [team, able, staying] = await Promise.all([
    db.findTeam(teamId),
    ableAmong(ids, erasing),
    stayingAmong(ids, erasing),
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
  /* Sorted by joining already, and the sort keeps that within a rank. */
  const [first] = others
    .filter((member) => can.has(String(member.userId)))
    .sort((a, b) => rank(a) - rank(b));
  const heir = first ? String(first.userId) : (staying[0] ?? null);
  if (heir == null && !removes) {
    return 0;
  }
  const moved = await db.handOnTeamProjects(teamId, userId, heir);
  /* The heir may have left while this was being chosen: what they were handed passes on in turn. */
  if (heir != null && (await db.findMembership(teamId, heir)) == null) {
    await handOnProjects(teamId, heir, { erasing, removes });
  }
  return moved;
}

/** Before the erasure takes their account: everything a team owns that came from them passes on. */
async function handOnProjectsOf(userId, deps) {
  for (const teamId of await db.findTeamsOfProjectsFrom(userId)) {
    await handOnProjects(teamId, userId, { ...deps, removes: true });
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
    /* People whose access only ended may come back: the team and what it owns wait for them. */
    keeps: async (userIds) => (await stayingAmong(userIds, erasing)).length > 0,
    closing: async (teamId) => {
      for (const holding of holdings({ erasing })) {
        await holding.move(teamId, null);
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

module.exports = {
  handOnTeams,
  handOnProjects,
  handOnProjectsOf,
  takeOut,
  holdings,
  mayReturnTo,
};
