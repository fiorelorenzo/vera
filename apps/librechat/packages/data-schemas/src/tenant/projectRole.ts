/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Whose a project is").
 *
 * What a person is to a chat project: the one rule, which the head's methods read, and the projects service keeps its own
 * copy of (`src/services/projects/records.mjs`). A project is its `user`'s until a team owns it (`teamId`). Then nobody owns it
 * by name, the person it came from included: the team's managers do what an owner does, and everybody else has what the
 * grants give them. With teams off no team runs anything, and the project is its `user`'s as before it was given.
 */
import type { Model } from 'mongoose';
import type { ITeam, ITeamMembership } from '~/models/team';
import { teamIdsOf, teamsHeldOn, TEAM_ACCOUNT_FIELDS, type TeamAccount } from './teamsHeld';
import { teamPermissions } from './teamRules';
import { installationWork } from './door';

export type ProjectRole = 'owner' | 'manager' | 'editor' | 'viewer';

export function projectRoleOf(
  user: string,
  project: { user?: unknown; teamId?: unknown },
  held: { grant?: 'editor' | 'viewer'; manages?: boolean } = {},
): ProjectRole | null {
  if (project.teamId == null || !teamsHeldOn()) {
    return String(project.user) === user ? 'owner' : (held.grant ?? null);
  }
  return held.manages ? 'manager' : (held.grant ?? null);
}

/** The teams `user` is in now where a role of theirs has `settings`: what they manage of what those teams own. */
export async function managedTeamIds(
  mongoose: typeof import('mongoose'),
  user: string,
): Promise<Set<string>> {
  if (!teamsHeldOn()) {
    return new Set();
  }
  const User = mongoose.models.User as Model<TeamAccount>;
  const account = await User.findById(user).select(TEAM_ACCOUNT_FIELDS).lean<TeamAccount>();
  const open = await teamIdsOf(mongoose, user, account);
  if (open.length === 0) {
    return new Set();
  }
  const Membership = mongoose.models.VeraMembership as Model<ITeamMembership>;
  const Team = mongoose.models.VeraTeam as Model<ITeam>;
  return installationWork('grant-check', async () => {
    const memberships = await Membership.find({ userId: user, teamId: { $in: open } })
      .select('teamId roles')
      .lean<Array<Pick<ITeamMembership, 'teamId' | 'roles'>>>();
    const teams = await Team.find({ _id: { $in: memberships.map((each) => each.teamId) } })
      .select('roles')
      .lean<Array<Pick<ITeam, '_id' | 'roles'>>>();
    const roles = new Map(teams.map((team) => [String(team._id), team.roles]));
    return new Set(
      memberships
        .filter((each) =>
          teamPermissions(roles.get(String(each.teamId)), each.roles).includes('settings'),
        )
        .map((each) => String(each.teamId)),
    );
  });
}
