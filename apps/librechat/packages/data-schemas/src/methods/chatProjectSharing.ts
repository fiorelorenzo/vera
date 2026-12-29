/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md, "Shared projects".
 *
 * A project shared with people and roles of the installation: an ACL entry per principal, as a shared chat has, with read or edit.
 * The record stays the owner's; a grant adds who else reads it, and every read asks again, so a removed grant stops at once.
 * The projects service reads the same entries (`src/services/projects/records.mjs`).
 */
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { Model, Types } from 'mongoose';
import type { IAclEntry, IChatProjectDocument, IConversation, IUser } from '~/types';
import { isValidObjectIdString } from '~/utils/objectId';
import { installationWork } from '~/tenant/door';
import { rolesHeld, EXTRA_ROLE_FIELDS, type RoleAccount } from '~/tenant/rolesHeld';
import {
  teamIdsOf,
  teamsHeldOn,
  heldByNoTeam,
  TEAM_ACCOUNT_FIELDS,
  type TeamAccount,
} from '~/tenant/teamsHeld';
import { newsSince } from '~/tenant/newsSince';

/** What someone who is not the owner may do with a project. */
export type ChatProjectShare = 'editor' | 'viewer';

type Entry = {
  resourceId: Types.ObjectId;
  permBits?: number;
  principalType: string;
  principalId?: unknown;
  createdAt?: Date;
  announce?: boolean;
};

/**
 * A project's grants to one person: what they may do, when the newest one that is news to them was made, and the team of theirs
 * it was given to first, which the lists group it under.
 */
type Granted = { access: ChatProjectShare; news?: number; team?: string };

/** The projects shared with `user`, by id: named to them, to their role or to a team they are in. */
export async function sharedChatProjects(
  mongoose: typeof import('mongoose'),
  user: string,
): Promise<Map<string, ChatProjectShare>> {
  const granted = await grantedChatProjects(mongoose, user);
  await withoutEndedOwners(mongoose, granted);
  return new Map([...granted].map(([id, { access }]) => [id, access]));
}

/**
 * The same, each with its owner: what a pass for the project is made of. `news` says, for the list alone, when the newest grant
 * that is news to the person was made (`tenant/newsSince.ts`): it costs reads of its own.
 */
export async function openChatProjects(
  mongoose: Parameters<typeof sharedChatProjects>[0],
  user: string,
  { news = false }: { news?: boolean } = {},
): Promise<Map<string, Granted & { owner?: string }>> {
  const shared = await grantedChatProjects(mongoose, user, news);
  const owners = await withoutEndedOwners(mongoose, shared);
  return new Map([...shared].map(([id, grant]) => [id, { ...grant, owner: owners.get(id) }]));
}

/**
 * The projects shared with `user` that are closed for now, their owner's access having ended: their chats in them are not taken out (they are back
 * in the project if the owner is added again, or the erasure passes it on), and are listed among their own meanwhile.
 */
export async function closedChatProjects(
  mongoose: Parameters<typeof sharedChatProjects>[0],
  user: string,
): Promise<Set<string>> {
  const granted = await grantedChatProjects(mongoose, user);
  const ids = [...granted.keys()];
  await withoutEndedOwners(mongoose, granted);
  return new Set(ids.filter((id) => !granted.has(id)));
}

/** Every project a grant names `user`, their role or a team of theirs on, whether or not it opens anything now. */
async function grantedChatProjects(
  mongoose: Parameters<typeof sharedChatProjects>[0],
  user: string,
  news = false,
): Promise<Map<string, Granted>> {
  const shared = new Map<string, Granted>();
  if (!isValidObjectIdString(user)) {
    return shared;
  }
  const User = mongoose.models.User as Model<IUser>;
  const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
  const userId = new mongoose.Types.ObjectId(user);
  const teams = teamsHeldOn();
  const account = await User.findById(userId)
    .select(teams ? `${EXTRA_ROLE_FIELDS} ${TEAM_ACCOUNT_FIELDS}` : EXTRA_ROLE_FIELDS)
    .lean<RoleAccount & TeamAccount>();
  const teamIds = teams ? await teamIdsOf(mongoose, userId, account) : [];
  const principals = [
    { principalType: PrincipalType.USER, principalId: userId },
    ...rolesHeld(account?.role, account).map((name) => ({
      principalType: PrincipalType.ROLE,
      principalId: name,
    })),
    ...teamIds.map((teamId) => ({ principalType: PrincipalType.TEAM, principalId: teamId })),
  ];
  const entries = await AclEntry.find({ resourceType: ResourceType.PROJECT, $or: principals })
    .select('resourceId permBits principalType principalId createdAt announce')
    .sort({ createdAt: 1, _id: 1 })
    .lean<Entry[]>();
  /* Nothing more is read where no grant could be news. */
  const since =
    news && entries.some((entry) => entry.announce === true)
      ? await newsSince(mongoose, user)
      : null;
  for (const entry of entries) {
    const id = String(entry.resourceId);
    const bits = entry.permBits ?? 0;
    if ((bits & PermissionBits.VIEW) === 0) {
      continue;
    }
    const held = shared.get(id);
    const access = (bits & PermissionBits.EDIT) !== 0 ? 'editor' : (held?.access ?? 'viewer');
    const made = entry.createdAt?.getTime() ?? 0;
    const isNews = since != null && entry.announce === true && made >= since(entry);
    const team =
      held?.team ??
      (entry.principalType === PrincipalType.TEAM ? String(entry.principalId) : undefined);
    shared.set(id, { access, team, news: isNews ? Math.max(made, held?.news ?? 0) : held?.news });
  }
  return shared;
}

/**
 * A grant of someone whose access ended opens nothing. The grant itself stays: it says what was shared, which decides what an
 * erasure passes on. Takes those out of `shared`, with the ids of projects that are gone, and answers whose each of the rest is.
 */
async function withoutEndedOwners(
  mongoose: Parameters<typeof sharedChatProjects>[0],
  shared: Map<string, unknown>,
): Promise<Map<string, string>> {
  if (shared.size === 0) {
    return new Map();
  }
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const User = mongoose.models.User as Model<IUser>;
  const [owned, ended] = await installationWork('grant-check', async () => {
    const projects = await ChatProject.find({ _id: { $in: [...shared.keys()] } })
      .select('user teamId')
      .lean<Array<{ _id: Types.ObjectId; user: string; teamId?: Types.ObjectId }>>();
    const owners = projects.map((project) => String(project.user)).filter(isValidObjectIdString);
    const gone = await User.find({ _id: { $in: owners }, accessEndedAt: { $ne: null } })
      .select('_id')
      .lean<Array<{ _id: Types.ObjectId }>>();
    return [projects, new Set(gone.map((user) => String(user._id)))] as const;
  });
  const owners = new Map<string, string>();
  for (const project of owned) {
    const owner = String(project.user);
    /* What a team owns keeps opening whoever it came from. */
    if (ended.has(owner) && (project.teamId == null || !teamsHeldOn())) {
      shared.delete(String(project._id));
    } else {
      owners.set(String(project._id), owner);
    }
  }
  return owners;
}

/** Whether anyone besides its owner reads this project. */
export async function isSharedChatProject(
  mongoose: typeof import('mongoose'),
  projectId: string,
): Promise<boolean> {
  if (!isValidObjectIdString(projectId)) {
    return false;
  }
  const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
  return (
    (await AclEntry.exists({
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
    })) != null
  );
}

/** Every grant on these projects, removed: they are the owner's alone again. */
export async function unshareChatProjects(
  mongoose: typeof import('mongoose'),
  projectIds: string[],
): Promise<void> {
  const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
  await AclEntry.deleteMany({
    resourceType: ResourceType.PROJECT,
    resourceId: { $in: projectIds.map((id) => new mongoose.Types.ObjectId(id)) },
  });
}

/**
 * Takes out of the project the chats of whoever no longer reads it, so they are back among that person's own chats rather than
 * filed in a project they cannot open.
 */
export async function detachUnsharedChats(
  mongoose: typeof import('mongoose'),
  projectId: string,
): Promise<void> {
  if (!isValidObjectIdString(projectId)) {
    return;
  }
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  await installationWork('grant-change', async () => {
    const project = await ChatProject.findById(projectId)
      .select('user teamId')
      .lean<{ user: string; teamId?: unknown }>();
    const filed = await Conversation.distinct('user', { chatProjectId: projectId });
    for (const user of filed.map(String)) {
      if (
        (user === project?.user && (project.teamId == null || !teamsHeldOn())) ||
        (await sharedChatProjects(mongoose, user)).has(projectId)
      ) {
        continue;
      }
      await Conversation.updateMany(
        { user, chatProjectId: projectId },
        { $unset: { chatProjectId: '' } },
      );
    }
  });
}

/**
 * Takes this person's chats out of the projects they no longer reach, however that happened (a grant removed, a role changed):
 * filed in a project they cannot open, a chat would be in none of their lists.
 */
export async function leaveUnreachableProjects(
  mongoose: typeof import('mongoose'),
  user: string,
  shared: ReadonlyMap<string, ChatProjectShare>,
): Promise<void> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const filed: unknown[] = await Conversation.distinct('chatProjectId', {
    user,
    chatProjectId: { $ne: null },
  });
  let others = filed.map(String).filter((id) => isValidObjectIdString(id) && !shared.has(id));
  if (others.length > 0) {
    const closed = await closedChatProjects(mongoose, user);
    others = others.filter((id) => !closed.has(id));
  }
  if (others.length === 0) {
    return;
  }
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const own = await ChatProject.find({ user, ...heldByNoTeam(), _id: { $in: others } })
    .select('_id')
    .lean<Array<{ _id: unknown }>>();
  const owned = new Set(own.map((project) => String(project._id)));
  const lost = others.filter((id) => !owned.has(id));
  if (lost.length > 0) {
    await Conversation.updateMany(
      { user, chatProjectId: { $in: lost } },
      { $unset: { chatProjectId: '' } },
    );
  }
}
