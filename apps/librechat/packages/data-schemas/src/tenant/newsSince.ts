/**
 * TENANT-ONLY. From when a grant is news to the person who reads by it, for the dot on what is shared with them: one that names them
 * always; one to a team they made a membership of, from that day; one to a role or to the installation's own team, from the day
 * their account was made. What was given before the person joined is not news, so that a newcomer is not buried.
 */
import { PrincipalType } from 'librechat-data-provider';
import type { Model, Types } from 'mongoose';
import type { ITeamMembership } from '~/models/team';
import type { IUser } from '~/types';
import { installationWork } from './door';
import { teamsHeldOn } from './teamsHeld';

export interface NewsGrant {
  principalType: string;
  principalId?: unknown;
}

export async function newsSince(
  mongoose: typeof import('mongoose'),
  userId: string,
): Promise<(grant: NewsGrant) => number> {
  const User = mongoose.models.User as Model<IUser>;
  const Membership = mongoose.models.VeraMembership as Model<ITeamMembership>;
  const account = await User.findById(new mongoose.Types.ObjectId(userId))
    .select('createdAt')
    .lean<{ createdAt?: Date }>();
  const memberships = teamsHeldOn()
    ? await installationWork('grant-check', () =>
        Membership.find({ userId })
          .select('teamId joinedAt')
          .lean<Array<{ teamId: Types.ObjectId; joinedAt?: Date }>>(),
      )
    : [];
  const joined = new Map(
    memberships.map((each) => [String(each.teamId), each.joinedAt?.getTime() ?? 0]),
  );
  const made = account?.createdAt?.getTime() ?? 0;
  return ({ principalType, principalId }) => {
    if (principalType === PrincipalType.USER) {
      return 0;
    }
    return principalType === PrincipalType.TEAM ? (joined.get(String(principalId)) ?? made) : made;
  };
}
