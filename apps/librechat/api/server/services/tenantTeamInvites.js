/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The head's side of invitations into a team (packages/api `tenant/teamInvites.ts`): the token collection, the mail, the accounts.
 */
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { createTeamInvites } = require('@librechat/api');
const { logger, installationWork } = require('@librechat/data-schemas');
const {
  teamsOn,
  mayInvite,
  mayJoinTeam,
  inTooManyTeams,
} = require('~/server/services/tenantTeamPermissions');
const { isListedAddress } = require('~/server/services/tenantAccess');
const { isAccessEnded } = require('~/server/services/accessEnded');
const db = require('~/models');

/** Required when asked: the invites, the erasure and the guests each load files that load this one. */
const links = () => require('~/server/services/tenantInvites');
const accountMail = () => require('~/server/services/tenantAccountMail').defaultAccountMail();
const Token = () => mongoose.models.Token;

const passwordFields = (password) => ({
  password: bcrypt.hashSync(password, bcrypt.genSaltSync(10)),
  emailVerified: true,
});

/** A person account: theirs, in no role of the installation, and made with its first minutes to go through. */
async function createPerson({ email, name, password }) {
  const local = email.split('@')[0];
  const appConfig = await require('~/server/services/Config').getAppConfig({});
  return db.createUser(
    {
      ...passwordFields(password),
      provider: 'local',
      email,
      username: await links().freeUsername(mongoose.models.User, email),
      name: [name.slice(0, 80), local, email].find((each) => each.length >= 3) ?? email,
      avatar: null,
      role: 'PERSON',
    },
    appConfig?.balance,
    true,
    true,
  );
}

/** A guest's account becomes a person's: its end date goes, with the record of who had invited the guest. */
async function takeGuest(userId, password) {
  await db.updateUser(
    userId,
    {
      ...passwordFields(password),
      role: 'PERSON',
      guestExpiresAt: null,
      credentialsChangedAt: new Date(),
    },
    {},
    { preserveExpiresAt: true },
  );
  await db.deleteAllUserSessions({ userId });
  /* No machine of the time before answers for a person's account. */
  await require('~/server/services/machines').revokeAllMachines(userId);
  await require('~/server/services/tenantGuests').guestModel().deleteOne({ userId });
}

let shared;
/** Built on first use, so requiring this file touches no database. */
function defaultTeamInvites() {
  shared ??= createTeamInvites({
    findTeam: db.findTeam,
    findMembership: db.findMembership,
    addMembership: db.addMembership,
    listTeamMembers: db.listTeamMembers,
    removeMembership: db.removeMembership,
    /* A team's invitations: tokens picked by their team, whose ids are nobody's account. */
    endTokens: (filter) =>
      installationWork('invitation-list', () =>
        Token().updateMany(filter, { $set: { 'metadata.ended': true } }),
      ),
    isListed: isListedAddress,
    inTooManyTeams,
    listTokens: (filter) =>
      installationWork('invitation-list', () =>
        Token().find(filter).sort({ createdAt: -1 }).lean(),
      ),
    createToken: (record) => Token().create(record),
    claimToken: (filter) =>
      installationWork('invitation-list', () => Token().findOneAndDelete(filter).lean()),
    deleteTokens: (filter) => installationWork('invitation-list', () => Token().deleteMany(filter)),
    findUser: db.findUser,
    findUsers: db.findUsers,
    mayInvite,
    mayJoin: mayJoinTeam,
    mail: (invite) => accountMail().teamInvite(invite),
    newId: () => new mongoose.Types.ObjectId(),
    createPerson,
    takeGuest,
    isAccessEnded,
    isErasing: (email) => require('~/server/services/tenantErasure').isErasingAddress(email),
    passwordsOn: () => links().passwordsOn(),
    passwordOk: (password) => links().passwordOk(password),
  });
  return shared;
}

/** For the OpenID strategy: false, with no database read, wherever the installation has no teams. */
async function admitsTeamInvitee(email) {
  if (!teamsOn()) {
    return false;
  }
  try {
    return await installationWork('sign-in', () => defaultTeamInvites().admits(email));
  } catch (error) {
    logger.error(`[tenant/teams] an address could not be checked: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = { defaultTeamInvites, admitsTeamInvitee, takeGuest };
