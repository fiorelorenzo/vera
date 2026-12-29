/** TENANT-ONLY: teams and who is in them (models/team.ts). What may be done to them is decided above (packages/api `tenant/teams.ts`). */
import { PrincipalType } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IAclEntry } from '~/types';
import type { ITeam, ITeamMembership, TeamRole, ITeamGive, TeamGiveKind } from '~/models/team';
import { installationWork } from '~/tenant/door';
import { createIndexesWithRetry } from '~/utils/retry';

export type TeamRecord = Pick<
  ITeam,
  '_id' | 'tenantId' | 'kind' | 'name' | 'roles' | 'createdBy' | 'createdAt' | 'closedAt'
>;
export type MembershipRecord = Pick<
  ITeamMembership,
  '_id' | 'teamId' | 'userId' | 'roles' | 'invitedBy' | 'joinedAt'
>;

/** A team whose last owner is gone, and who it passed to; no heir means nobody was left and it was closed. */
export interface TeamHandOn {
  teamId: string;
  name: string;
  heirId: string | null;
}

export type TeamGiveRecord = Pick<
  ITeamGive,
  'tenantId' | 'teamId' | 'kind' | 'ref' | 'givenBy' | 'givenAt'
>;

export interface TeamMethods {
  ensureHomeTeam: () => Promise<void>;
  findHomeTeam: () => Promise<TeamRecord | null>;
  /** An open team by id, or null. */
  findTeam: (teamId: string) => Promise<TeamRecord | null>;
  /** A closed made team: its memberships are there only where its close has not finished. */
  findClosedTeam: (teamId: string) => Promise<TeamRecord | null>;
  createTeam: (name: string, ownerId: string) => Promise<TeamRecord>;
  renameTeam: (teamId: string, name: string) => Promise<void>;
  setTeamRoles: (teamId: string, roles: TeamRole[]) => Promise<void>;
  /** What the teams `teamIds` were given, oldest first. */
  listTeamGives: (teamIds: string[]) => Promise<TeamGiveRecord[]>;
  /** Everything of `kind` any team was given. */
  listGivesOfKind: (kind: TeamGiveKind) => Promise<TeamGiveRecord[]>;
  /** Gives `ref` to the team; false where it has it already. */
  giveToTeam: (teamId: string, kind: TeamGiveKind, ref: string, by: string) => Promise<boolean>;
  /** Takes `ref` back from the team; false where it had not got it. */
  takeFromTeam: (teamId: string, kind: TeamGiveKind, ref: string) => Promise<boolean>;
  /**
   * Removes what was granted or given to the team, marks it closed and removes who is in it, `beforeMembersGo` run just ahead
   * of that last step.
   */
  closeTeam: (teamId: string, beforeMembersGo?: () => Promise<unknown>) => Promise<void>;
  listTeamMembers: (teamId: string) => Promise<MembershipRecord[]>;
  findMembershipsOfUser: (userId: string) => Promise<MembershipRecord[]>;
  findMembership: (teamId: string, userId: string) => Promise<MembershipRecord | null>;
  setMembershipRoles: (teamId: string, userId: string, roles: string[]) => Promise<void>;
  removeMembership: (teamId: string, userId: string) => Promise<void>;
  addMembership: (
    teamId: string,
    userId: string,
    roles: string[],
    invitedBy: string,
  ) => Promise<void>;
  /** Puts a removed membership back as it was. */
  restoreMembership: (membership: MembershipRecord) => Promise<void>;
  /** Passes on every team `userId` alone owns: to the longest-standing administrator, else member, else it closes. */
  handOnTeamsOf: (userId: string, rules?: HandOnRules) => Promise<TeamHandOn[]>;
}

export interface HandOnRules {
  /** Those of `userIds` who can own a team: an account that ended, a guest's or one being erased cannot. */
  eligible?: (userIds: string[]) => Promise<string[]>;
  /** Whether a team nobody can own now stays all the same, for the others in it. */
  keeps?: (userIds: string[]) => Promise<boolean>;
  /** Run before a team nobody can own is closed. */
  closing?: (teamId: string) => Promise<unknown>;
}

export function createTeamMethods(mongoose: typeof import('mongoose')): TeamMethods {
  const teams = () => mongoose.models.VeraTeam as Model<ITeam>;
  const memberships = () => mongoose.models.VeraMembership as Model<ITeamMembership>;
  const gives = () => mongoose.models.VeraTeamGive as Model<ITeamGive>;

  /** The installation's own team, made once: a second start finds it, and two starting together leave one. */
  async function ensureHomeTeam(): Promise<void> {
    /* The unique index is what keeps one: two heads start together in an update, and it may not be there yet. */
    await createIndexesWithRetry(teams());
    try {
      await installationWork('installation-record', () =>
        teams().updateOne({ kind: 'home' }, { $setOnInsert: { kind: 'home' } }, { upsert: true }),
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
    }
  }

  /* TENANT-ONLY: the installation's own team, which is nobody's. */
  const findHomeTeam: TeamMethods['findHomeTeam'] = () =>
    installationWork('installation-record', () =>
      teams().findOne({ kind: 'home' }).lean<TeamRecord | null>(),
    );

  const findTeam: TeamMethods['findTeam'] = async (teamId) =>
    mongoose.isValidObjectId(teamId)
      ? teams().findOne({ _id: teamId, closedAt: null }).lean<TeamRecord | null>()
      : null;

  const createTeam: TeamMethods['createTeam'] = async (name, ownerId) => {
    const team = await teams().create({ kind: 'made', name, createdBy: ownerId });
    await memberships().create({ teamId: team._id, userId: ownerId, roles: ['owner'] });
    return team.toObject<TeamRecord>();
  };

  const renameTeam: TeamMethods['renameTeam'] = async (teamId, name) => {
    await teams().updateOne({ _id: teamId }, { $set: { name } });
  };

  const setTeamRoles: TeamMethods['setTeamRoles'] = async (teamId, roles) => {
    await teams().updateOne({ _id: teamId }, { $set: { roles } });
  };

  const findClosedTeam: TeamMethods['findClosedTeam'] = async (teamId) =>
    mongoose.isValidObjectId(teamId)
      ? teams()
          .findOne({ _id: teamId, kind: 'made', closedAt: { $ne: null } })
          .lean<TeamRecord | null>()
      : null;

  const closeTeam: TeamMethods['closeTeam'] = async (teamId, beforeMembersGo) => {
    if ((await teams().exists({ _id: teamId, kind: 'made' })) == null) {
      return;
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const removeGrants = () =>
      installationWork('grant-change', () =>
        AclEntry.deleteMany({
          principalType: PrincipalType.TEAM,
          /* `principalId` takes any type, so nothing casts it. */
          principalId: new mongoose.Types.ObjectId(teamId),
        }),
      );
    /* The grants first: a close that stops here leaves a team still open, which is closed again. */
    await removeGrants();
    await teams().updateOne({ _id: teamId, kind: 'made' }, { $set: { closedAt: new Date() } });
    /* And once more: a grant written between the two would be on a closed team, listed to nobody and counted as sharing. */
    await removeGrants();
    await gives().deleteMany({ teamId });
    /* Last the memberships, so that a close that stopped before them is still somebody's to ask again. */
    await beforeMembersGo?.();
    await memberships().deleteMany({ teamId });
  };

  const listTeamGives: TeamMethods['listTeamGives'] = async (teamIds) =>
    teamIds.length === 0
      ? []
      : gives()
          .find({ teamId: { $in: teamIds } })
          .sort({ givenAt: 1, _id: 1 })
          .lean<TeamGiveRecord[]>();

  /* What the installation gave, every team's: it names no team, whoever asks. */
  const listGivesOfKind: TeamMethods['listGivesOfKind'] = (kind) =>
    installationWork('installation-record', () => gives().find({ kind }).lean<TeamGiveRecord[]>());

  const giveToTeam: TeamMethods['giveToTeam'] = async (teamId, kind, ref, by) => {
    try {
      await gives().create({ teamId, kind, ref, givenBy: by });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
      return false;
    }
  };

  const takeFromTeam: TeamMethods['takeFromTeam'] = async (teamId, kind, ref) =>
    (await gives().deleteOne({ teamId, kind, ref })).deletedCount > 0;

  const listTeamMembers: TeamMethods['listTeamMembers'] = (teamId) =>
    memberships().find({ teamId }).sort({ joinedAt: 1, _id: 1 }).lean<MembershipRecord[]>();

  const findMembershipsOfUser: TeamMethods['findMembershipsOfUser'] = (userId) =>
    memberships().find({ userId }).sort({ joinedAt: 1, _id: 1 }).lean<MembershipRecord[]>();

  const findMembership: TeamMethods['findMembership'] = async (teamId, userId) =>
    mongoose.isValidObjectId(userId)
      ? memberships().findOne({ teamId, userId }).lean<MembershipRecord | null>()
      : null;

  const setMembershipRoles: TeamMethods['setMembershipRoles'] = async (teamId, userId, roles) => {
    await memberships().updateOne({ teamId, userId }, { $set: { roles } });
  };

  const removeMembership: TeamMethods['removeMembership'] = async (teamId, userId) => {
    await memberships().deleteOne({ teamId, userId });
  };

  const addMembership: TeamMethods['addMembership'] = async (teamId, userId, roles, invitedBy) => {
    try {
      await memberships().create({ teamId, userId, roles, invitedBy });
    } catch (error) {
      /* Accepted twice at once: they are in. */
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
    }
  };

  const restoreMembership: TeamMethods['restoreMembership'] = async (membership) => {
    await memberships().create(membership);
  };

  const handOnTeamsOf: TeamMethods['handOnTeamsOf'] = async (userId, rules = {}) => {
    const handed: TeamHandOn[] = [];
    for (const held of await findMembershipsOfUser(userId)) {
      const teamId = String(held.teamId);
      const team = held.roles.includes('owner') ? await findTeam(teamId) : null;
      if (team == null) {
        continue;
      }
      let others = (await listTeamMembers(teamId)).filter(
        (member) => String(member.userId) !== userId,
      );
      const rest = others.map((member) => String(member.userId));
      if (rules.eligible) {
        const able = new Set(await rules.eligible(others.map((member) => String(member.userId))));
        others = others.filter((member) => able.has(String(member.userId)));
      }
      if (others.some((member) => member.roles.includes('owner'))) {
        continue;
      }
      const heir = others.find((member) => member.roles.includes('administrator')) ?? others[0];
      if (heir == null) {
        if (await rules.keeps?.(rest)) {
          continue;
        }
        await rules.closing?.(teamId);
        await closeTeam(teamId);
      } else {
        await setMembershipRoles(teamId, String(heir.userId), ['owner', ...heir.roles]);
      }
      handed.push({
        teamId,
        name: team.name ?? '',
        heirId: heir ? String(heir.userId) : null,
      });
    }
    return handed;
  };

  return {
    ensureHomeTeam,
    findHomeTeam,
    findTeam,
    findClosedTeam,
    createTeam,
    renameTeam,
    setTeamRoles,
    closeTeam,
    listTeamGives,
    listGivesOfKind,
    giveToTeam,
    takeFromTeam,
    listTeamMembers,
    findMembershipsOfUser,
    findMembership,
    setMembershipRoles,
    removeMembership,
    addMembership,
    restoreMembership,
    handOnTeamsOf,
  };
}
