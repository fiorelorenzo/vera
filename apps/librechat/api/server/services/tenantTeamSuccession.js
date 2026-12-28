/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The teams of somebody being erased: one they alone owned passes to its longest-standing administrator, else member, whose
 * account can own it (not ended, not a guest's, not being erased too), who is told by mail. With nobody left, what the team
 * owns goes the way of the erased person's and the team closes.
 */
const { logger } = require('@librechat/data-schemas');
const { teamHoldings } = require('@librechat/api');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isGuest } = require('~/server/services/guestRole');
const db = require('~/models');

/** Required when asked: the erasure loads this file, and it asks the erasure who else is being erased. */
const beingErased = () => require('~/server/services/tenantErasure').erasingAddresses();
const accountMail = () => require('~/server/services/tenantAccountMail').defaultAccountMail();

/**
 * @param {string} userId the account being erased
 * @param {{ erasing?: () => Promise<Set<string>>, mail?: () => { teamHandedOn: (email: string, team: string) => Promise<unknown> } }} [deps]
 */
async function handOnTeams(userId, { erasing = beingErased, mail = accountMail } = {}) {
  const addresses = new Map();
  const handed = await db.handOnTeamsOf(userId, {
    eligible: async (userIds) => {
      const [accounts, going] = await Promise.all([
        db.findUsers({ _id: { $in: userIds } }, 'email role accessEndedAt guestExpiresAt'),
        erasing(),
      ]);
      const able = accounts.filter(
        (account) =>
          !isGuest(account) && !isAccessEnded(account) && !going.has(account.email?.toLowerCase()),
      );
      for (const account of able) {
        addresses.set(String(account._id), account.email);
      }
      return able.map((account) => String(account._id));
    },
    closing: async (teamId) => {
      for (const holding of teamHoldings) {
        await holding.move(teamId, userId);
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

module.exports = { handOnTeams };
