/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What the installation lets a person do about teams (docs/administer/multi-user.md, "Teams"): `mayMakeTeam(person)` and
 * `mayInvite(person, team, address)`. A team's own roles are needed as well and are never enough. Nothing else reads the
 * settings behind the two, so that what answers them can change without touching a caller.
 */
const { teamPermissions } = require('@librechat/api');
const { can, tenantActive, tenantAccess } = require('~/server/services/tenantAccess');
const { isOutsider } = require('~/server/services/guestRole');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { installationWork } = require('@librechat/data-schemas');
const db = require('~/models');

/** The installation has teams: `features.teams` of the tenant file. */
const teamsOn = (person) => tenantActive() && tenantAccess(person?.tenantId)?.teams !== undefined;

/**
 * A person is in one team at most until data is kept apart by the team it came from (docs/develop/decisions.md, "Teams").
 * Only a test sets this.
 */
const secondTeamAllowed = () => process.env.TENANT_TEAMS_SECOND_FOR_TESTS === 'true';

/** Whether `person` is in a team already: an account of the installation is in its team, anybody else in those that list them. */
async function inATeam(person) {
  if (!isOutsider(person)) {
    return true;
  }
  return (await db.findMembershipsOfUser(String(person.id ?? person._id))).length > 0;
}

/**
 * The made teams an account in no role of the installation must leave or hand on before it is taken into it (the installation
 * is a team of its own): `[{ id, name }]`, none where nothing is in the way.
 */
async function teamsToLeave(userId) {
  if (secondTeamAllowed()) {
    return [];
  }
  const held = await db.findMembershipsOfUser(String(userId));
  const teams = await Promise.all(held.map((membership) => db.findTeam(String(membership.teamId))));
  return teams.filter(Boolean).map((team) => ({ id: String(team._id), name: team.name ?? '' }));
}

/** Whether an account in no role of the installation is in more teams than it may be, asked after one was added. */
const inTooManyTeams = async (userId) =>
  !secondTeamAllowed() && (await db.findMembershipsOfUser(userId)).length > 1;

/** Whether `person` may be in one more team. */
const mayJoinTeam = async (person) => secondTeamAllowed() || !(await inATeam(person));

/**
 * Whether `person` may make a team now.
 * @param {{ id?: string, _id?: unknown, email?: string, role?: string, tenantId?: string }} person
 */
async function mayMakeTeam(person) {
  return teamsOn(person) && can(person, 'teams.create') && (await mayJoinTeam(person));
}

/** How far the installation lets `person` invite: nobody, people who have an account, or anybody. */
function inviteReach(person) {
  if (!teamsOn(person)) {
    return 'nobody';
  }
  if (can(person, 'teams.invite.new')) {
    return 'anybody';
  }
  return can(person, 'teams.invite') ? 'accounts' : 'nobody';
}

/**
 * Whether an invitation of `person` into `team` may reach `address` now: the team lets them invite, and the installation lets
 * them invite that address, a new one making an account. Asked when the mail is sent, and again when an acceptance would make
 * one.
 * @param {object} person the inviter
 * @param {{ _id: unknown, kind: string, roles?: object[] }} team
 * @param {string} address
 */
async function mayInvite(person, team, address) {
  const reach = inviteReach(person);
  if (reach === 'nobody' || team.kind !== 'made' || isAccessEnded(person)) {
    return false;
  }
  const membership = await db.findMembership(String(team._id), String(person.id ?? person._id));
  if (membership == null || !teamPermissions(team.roles, membership.roles).includes('members')) {
    return false;
  }
  return (
    reach === 'anybody' ||
    (await installationWork('directory', () =>
      db.findUser({ email: address.toLowerCase() }, '_id'),
    )) != null
  );
}

module.exports = {
  teamsOn,
  mayJoinTeam,
  teamsToLeave,
  inTooManyTeams,
  mayMakeTeam,
  inviteReach,
  mayInvite,
};
