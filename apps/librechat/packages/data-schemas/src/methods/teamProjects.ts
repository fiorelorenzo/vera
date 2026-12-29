/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Whose a project is").
 *
 * How a chat project becomes a team's and stops being one, and what happens to it as people go. These act on records of other
 * people, so whoever calls has decided that it may. Every one of them is safe to run again after stopping anywhere: what
 * makes the record findable for the next run is written last.
 */
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { Model, Types } from 'mongoose';
import type { IAclEntry, IChatProjectDocument, IConversation } from '~/types';
import type { IProjectVersion } from '~/models/projectVersion';
import { detachUnsharedChats, unshareChatProjects } from './chatProjectSharing';
import { writingTeamGrant } from '~/tenant/teamsHeld';
import { installationWork } from '~/tenant/door';

export interface TeamProjectMethods {
  /** The project becomes the team's; false where it already belongs to one. Written after the team's grant. */
  giveProjectToTeam: (projectId: string, teamId: string) => Promise<boolean>;
  /**
   * The project stops being the team's and is private to whom it came from where `mayReturn` says so, else to `takerId`. The
   * team's own grant stays: the caller removes it afterwards, which leaves a project shared as any other is.
   */
  takeProjectFromTeam: (
    projectId: string,
    teamId: string,
    takerId: string,
    mayReturn: MayReturn,
  ) => Promise<void>;
  /** Whose the project is and which team owns it; null where there is none. */
  projectTeam: (projectId: string) => Promise<{ user: string; teamId: string | null } | null>;
  /** Whether giving the project would detach something: tracker links, a parent or sub-projects. */
  givingDetaches: (projectId: string) => Promise<boolean>;
  countTeamProjects: (teamId: string) => Promise<number>;
  /**
   * Gives up everything the team owns, as it closes. To `toUserId`, private. With nobody closing it (`null`: its last person
   * is being erased), each goes back to whom it came from where `mayReturn` says so, and else goes with the team.
   */
  releaseTeamProjects: (
    teamId: string,
    toUserId: string | null,
    mayReturn?: MayReturn,
  ) => Promise<number>;
  /** The teams that own a project `userId` is the `user` of. */
  findTeamsOfProjectsFrom: (userId: string) => Promise<string[]>;
  /** What came from `userId` in the team passes to `heirId`; with no heir it goes with them. */
  handOnTeamProjects: (teamId: string, userId: string, heirId: string | null) => Promise<number>;
}

/** The head's judgement of whether an account may have a project that leaves a team as its own again. */
export type MayReturn = (userId: string) => Promise<boolean>;

type Held = { _id: Types.ObjectId; user: string };

export function createTeamProjectMethods(mongoose: typeof import('mongoose')): TeamProjectMethods {
  const projects = () => mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const versions = () => mongoose.models.VeraProjectVersion as Model<IProjectVersion>;
  const acl = () => mongoose.models.AclEntry as Model<IAclEntry>;
  const across = <T>(work: () => Promise<T>) => installationWork('grant-change', work);
  const ofTeam = (teamId: string) => new mongoose.Types.ObjectId(teamId);

  /** Every grant but the owning team's, which makes the project its `user`'s alone once the team's row goes too. */
  const unshareBut = (project: Types.ObjectId, teamId: string) =>
    acl().deleteMany({
      resourceType: ResourceType.PROJECT,
      resourceId: project,
      $or: [
        { principalType: { $ne: PrincipalType.TEAM } },
        { principalId: { $ne: ofTeam(teamId) } },
      ],
    });

  /** Another mover took the record first: its versions go where it went. */
  async function followRecord(projectId: Types.ObjectId) {
    const now = await projects().findById(projectId).select('user').lean<Held>();
    if (now) {
      await versions().updateMany({ projectId }, { $set: { user: now.user } });
    }
  }

  /**
   * From a team's to `user`'s own: the others' grants, then the versions, and last the record, which the next run finds. The
   * team's row stays for the caller to remove, naming no grantor from the first write on, so that no read takes a take-out
   * that stopped before that for a give still to finish.
   */
  async function makeOwn({ _id, user: from }: Held, teamId: string, user: string) {
    await writingTeamGrant(
      { teamId, resourceType: ResourceType.PROJECT, resourceId: _id.toString() },
      () =>
        acl().updateOne(
          {
            resourceType: ResourceType.PROJECT,
            resourceId: _id,
            principalType: PrincipalType.TEAM,
            principalId: ofTeam(teamId),
          },
          { $unset: { grantedBy: '' } },
        ),
    );
    await unshareBut(_id, teamId);
    if (user !== from) {
      await versions().updateMany({ projectId: _id }, { $set: { user } });
    }
    const moved = await projects().updateOne(
      { _id, teamId: ofTeam(teamId) },
      { $set: { user }, $unset: { teamId: '' } },
    );
    if (moved.matchedCount === 0) {
      await followRecord(_id);
    }
  }

  /** Gone with whom it came from, the record last. */
  async function remove({ _id }: Held) {
    const id = _id.toString();
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    await Conversation.updateMany({ chatProjectId: id }, { $unset: { chatProjectId: '' } });
    await versions().deleteMany({ projectId: _id });
    await unshareChatProjects(mongoose, [id]);
    await projects().deleteOne({ _id });
  }

  const owned = (filter: { teamId: Types.ObjectId; user?: string }) =>
    projects().find(filter).select('user').lean<Held[]>();

  function giveProjectToTeam(projectId: string, teamId: string) {
    return across(async () => {
      const project = await projects()
        .findOne({ _id: projectId, teamId: null })
        .select('user')
        .lean<Held>();
      if (!project) {
        return false;
      }
      /* It leaves its place in the tree of the person's projects, and so does what sat under it. */
      await projects().updateMany(
        { user: project.user, parentProjectId: projectId },
        { $unset: { parentProjectId: '' } },
      );
      /* Its tracker links name the person's own connectors. */
      const given = await projects().updateOne(
        { _id: projectId, teamId: null },
        {
          $set: { teamId: ofTeam(teamId) },
          $unset: { parentProjectId: '', trackerLinks: '' },
          $inc: { contextRevision: 1 },
        },
      );
      return given.modifiedCount > 0;
    });
  }

  function takeProjectFromTeam(
    projectId: string,
    teamId: string,
    takerId: string,
    mayReturn: MayReturn,
  ) {
    return across(async () => {
      const project = await projects()
        .findOne({ _id: projectId, teamId: ofTeam(teamId) })
        .select('user')
        .lean<Held>();
      if (!project) {
        return;
      }
      await makeOwn(project, teamId, (await mayReturn(project.user)) ? project.user : takerId);
      /* A second run finds no team's record here: whoever lists their projects next repairs a chat this left filed. */
      await detachUnsharedChats(mongoose, projectId);
    });
  }

  function projectTeam(projectId: string) {
    return across(async () => {
      const project = await projects()
        .findById(projectId)
        .select('user teamId')
        .lean<{ user: string; teamId?: Types.ObjectId }>();
      return project
        ? { user: String(project.user), teamId: project.teamId ? String(project.teamId) : null }
        : null;
    });
  }

  function givingDetaches(projectId: string) {
    return across(async () => {
      const project = await projects()
        .findById(projectId)
        .select('user parentProjectId trackerLinks')
        .lean<{ user: string; parentProjectId?: string; trackerLinks?: unknown[] }>();
      return (
        project != null &&
        (Boolean(project.parentProjectId) ||
          (project.trackerLinks?.length ?? 0) > 0 ||
          (await projects().exists({ user: project.user, parentProjectId: projectId })) != null)
      );
    });
  }

  function countTeamProjects(teamId: string) {
    return across(() => projects().countDocuments({ teamId: ofTeam(teamId) }));
  }

  function releaseTeamProjects(teamId: string, toUserId: string | null, mayReturn?: MayReturn) {
    return across(async () => {
      const held = await owned({ teamId: ofTeam(teamId) });
      for (const project of held) {
        const user = toUserId ?? ((await mayReturn?.(project.user)) ? project.user : null);
        if (user == null) {
          await remove(project);
        } else {
          await makeOwn(project, teamId, user);
          await detachUnsharedChats(mongoose, project._id.toString());
        }
      }
      return held.length;
    });
  }

  function findTeamsOfProjectsFrom(userId: string) {
    return across(async () =>
      (await projects().distinct('teamId', { user: userId, teamId: { $ne: null } })).map(String),
    );
  }

  function handOnTeamProjects(teamId: string, userId: string, heirId: string | null) {
    return across(async () => {
      const held = await owned({ teamId: ofTeam(teamId), user: userId });
      for (const project of held) {
        if (heirId == null) {
          await remove(project);
          continue;
        }
        await versions().updateMany({ projectId: project._id }, { $set: { user: heirId } });
        const passed = await projects().updateOne(
          { _id: project._id, user: userId, teamId: ofTeam(teamId) },
          { $set: { user: heirId } },
        );
        if (passed.matchedCount === 0) {
          await followRecord(project._id);
        }
      }
      return held.length;
    });
  }

  return {
    giveProjectToTeam,
    takeProjectFromTeam,
    projectTeam,
    givingDetaches,
    countTeamProjects,
    releaseTeamProjects,
    findTeamsOfProjectsFrom,
    handOnTeamProjects,
  };
}
