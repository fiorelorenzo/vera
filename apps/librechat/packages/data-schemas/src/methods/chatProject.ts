import {
  FileContext,
  MAX_CHAT_PROJECT_FILES,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
} from 'librechat-data-provider';
import type { FilterQuery, Model, SortOrder, Types } from 'mongoose';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { TChatProjectsConfig } from 'librechat-data-provider';
import type {
  IAclEntry,
  InstructionChange,
  IChatProject,
  IChatProjectDocument,
  IConversation,
  IMongoFile,
} from '~/types';
import { buildRetentionVisibilityFilter } from '~/utils/retention';
import { isValidObjectIdString } from '~/utils/objectId';
import { escapeRegExp } from '~/utils/string';
import logger from '~/config/winston';

export type ChatProjectSortBy = 'name' | 'createdAt' | 'lastConversationAt';
export type ChatProjectSortDirection = 'asc' | 'desc';
import {
  assertChatProjectParent,
  ChatProjectParentError,
  oneMoveAtATime,
} from './chatProjectParent';
import { permissionBitSupersets } from './aclEntry';
import { cleanMemoryTags, projectMemoryTag } from './chatProjectMemory';
import { SEEN_BY_MAX } from './share';
import { teamsHeldOn, heldByNoTeam, teamIdsOf, TEAM_ACCOUNT_FIELDS } from '~/tenant/teamsHeld';
import { managedTeamIds, projectRoleOf } from '~/tenant/projectRole';
import type { TeamAccount } from '~/tenant/teamsHeld';
import type { IProjectVersion } from '~/models/projectVersion';
import {
  openChatProjects,
  unshareChatProjects,
  leaveUnreachableProjects,
} from './chatProjectSharing';
import { passOf, readThrough, leaveOpen, runAsPerson, installationWork } from '~/tenant/door';

export type CreateChatProjectInput = {
  name: string;
  description?: string | null;
  instructions?: string;
  /** TENANT-ONLY: the project this one sits under; `null` moves it to the top. */
  parentProjectId?: string | null;
  /** TENANT-ONLY: the voice the project is bound to; `null` leaves it to the chat voice alone. */
  voice?: string | null;
  /** TENANT-ONLY: the person is making it and will be asked what it is about. Read at creation alone. */
  firstBrief?: boolean;
  /** TENANT-ONLY: older memory tags that belong to the project. */
  memoryTags?: string[];
  /** TENANT-ONLY: set only by the route that checked them against the tracker (`tenantProjectWork.js`). */
  trackerLinks?: IChatProject['trackerLinks'];
};

/** `modelOverride`: a `<provider id>/<model id>` reference to set, `null` to clear. */
export type UpdateChatProjectInput = Partial<CreateChatProjectInput> & {
  modelOverride?: string | null;
  contextRevision?: number;
};

/** A reference is `<provider id>/<model id>`; this bounds what the project row stores, the allowed-list check is the caller's. */
export const MAX_MODEL_OVERRIDE_LENGTH = 200;

/** How long after a project is made its first brief may still be written with no proposal. */
export const FIRST_BRIEF_MS: number = 24 * 60 * 60 * 1000;

export const CHAT_PROJECT_CONFLICT = 'Project revision conflict';

export type ListChatProjectsOptions = {
  cursor?: string | null;
  limit?: number;
  sortBy?: ChatProjectSortBy;
  sortDirection?: ChatProjectSortDirection;
  search?: string;
};

export type ListChatProjectsResult = {
  projects: IChatProject[];
  nextCursor: string | null;
  /** TENANT-ONLY: some project of the person's is given to a team of theirs, on this page or not: the list is grouped. */
  grouped?: boolean;
};

export type DeleteChatProjectResult = {
  deletedCount: number;
  modifiedCount: number;
};

export type AssignConversationToProjectResult = {
  conversation: IConversation;
  previousProjectId: string | null;
  projectId: string | null;
};

export interface ChatProjectMethods {
  createChatProject(
    user: string,
    input: CreateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject>;
  getChatProject(user: string, projectId: string): Promise<IChatProject | null>;
  markChatProjectSeen: (user: string, projectId: string, owner: string) => Promise<void>;
  getChatProjectTrackerLinks: (
    user: string,
    projectId: string,
  ) => Promise<NonNullable<IChatProject['trackerLinks']>>;
  editSharedInstructions: (
    user: string,
    projectId: string,
    input: { instructions: string; contextRevision: number },
    limits?: Partial<ChatProjectLimits>,
  ) => Promise<IChatProject | null>;
  getInstructionHistory: (
    user: string,
    projectId: string,
  ) => Promise<{ changes: InstructionChange[]; teamHeld: boolean } | null>;
  clearInstructionHistory: (user: string, projectId: string) => Promise<boolean>;
  listChatProjects(
    user: string,
    options?: ListChatProjectsOptions,
  ): Promise<ListChatProjectsResult>;
  updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null>;
  deleteChatProject(user: string, projectId: string): Promise<DeleteChatProjectResult>;
  /** TENANT-ONLY: every project of `user`'s bound to `voice` is bound to none. */
  unbindChatProjectsVoice(user: string, voice: string): Promise<void>;
  deleteUserChatProjects(user: string): Promise<number>;
  addChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null>;
  removeChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
  ): Promise<IChatProject | null>;
  assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null>;
}

type ProjectCursor = {
  primary: string | null;
  id: string;
};
export type ChatProjectLimits = Pick<
  TChatProjectsConfig,
  'maxFiles' | 'maxInstructionsLength' | 'maxDescriptionLength'
>;

type ProjectStatsSnapshot = Pick<
  IChatProject,
  'conversationCount' | 'lastConversationAt' | 'lastConversationId'
>;
type ProjectLean = IChatProject & { _id: Types.ObjectId; opened?: Array<{ at?: Date }> };

const VALID_SORT_FIELDS = new Set<ChatProjectSortBy>(['name', 'createdAt', 'lastConversationAt']);
const PROJECT_STATS_REFRESH_MAX_ATTEMPTS = 8;
/** How many changes of a team's project's instructions are kept. */
const INSTRUCTION_HISTORY_MAX = 10;

const resolveChatProjectLimits = (limits?: Partial<ChatProjectLimits>): ChatProjectLimits => ({
  maxFiles: limits?.maxFiles ?? MAX_CHAT_PROJECT_FILES,
  maxInstructionsLength: limits?.maxInstructionsLength ?? MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  maxDescriptionLength: limits?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
});

function normalizeSortBy(sortBy?: string): ChatProjectSortBy {
  return VALID_SORT_FIELDS.has(sortBy as ChatProjectSortBy)
    ? (sortBy as ChatProjectSortBy)
    : 'lastConversationAt';
}

function normalizeSortDirection(sortDirection?: string): ChatProjectSortDirection {
  return sortDirection === 'asc' ? 'asc' : 'desc';
}

function normalizeLimit(limit?: number): number {
  if (!Number.isFinite(limit) || !limit) {
    return 25;
  }
  return Math.min(Math.max(Math.floor(limit), 1), 100);
}

function validateProjectInstructions(
  instructions: string | undefined,
  limits?: Partial<ChatProjectLimits>,
): string {
  if (instructions === undefined) {
    return '';
  }
  const { maxInstructionsLength } = resolveChatProjectLimits(limits);
  if (typeof instructions !== 'string' || instructions.length > maxInstructionsLength) {
    throw new Error('Invalid project instructions');
  }
  return instructions.trim();
}

function sanitizeProjectInput(
  input: CreateChatProjectInput,
  limits?: Partial<ChatProjectLimits>,
): CreateChatProjectInput {
  const { maxDescriptionLength } = resolveChatProjectLimits(limits);
  return {
    name: input.name.trim().slice(0, MAX_CHAT_PROJECT_NAME_LENGTH),
    description: input.description?.trim().slice(0, maxDescriptionLength) ?? '',
    instructions: validateProjectInstructions(input.instructions, limits),
    ...(input.parentProjectId ? { parentProjectId: input.parentProjectId } : {}),
    ...(input.voice ? { voice: input.voice } : {}),
  };
}

function parseCursor(cursor?: string | null): ProjectCursor | null {
  if (!cursor) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString()) as ProjectCursor;
    if (!decoded.id || !isValidObjectIdString(decoded.id)) {
      return null;
    }
    return {
      primary: decoded.primary ?? null,
      id: decoded.id,
    };
  } catch {
    logger.warn('[listChatProjects] Invalid cursor format, starting from beginning');
    return null;
  }
}

function encodeCursor(project: ProjectLean, sortBy: ChatProjectSortBy): string {
  let primary: string | null = null;
  if (sortBy === 'name') {
    primary = project.name;
  } else {
    const date = project[sortBy];
    primary = date instanceof Date ? date.toISOString() : null;
  }
  return Buffer.from(JSON.stringify({ primary, id: project._id.toString() })).toString('base64');
}

function cursorPrimaryValue(
  primary: string | null,
  sortBy: ChatProjectSortBy,
): string | Date | null | undefined {
  if (primary == null) {
    return sortBy === 'lastConversationAt' ? null : undefined;
  }

  if (sortBy === 'name') {
    return primary;
  }

  const date = new Date(primary);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function createCursorFilter(
  mongoose: typeof import('mongoose'),
  cursor: ProjectCursor | null,
  sortBy: ChatProjectSortBy,
  sortDirection: ChatProjectSortDirection,
): FilterQuery<IChatProjectDocument> | null {
  if (!cursor) {
    return null;
  }

  const op = sortDirection === 'asc' ? '$gt' : '$lt';
  const id = new mongoose.Types.ObjectId(cursor.id);
  const primary = cursorPrimaryValue(cursor.primary, sortBy);

  if (primary === undefined) {
    logger.warn('[listChatProjects] Invalid cursor primary value, starting from beginning');
    return null;
  }

  const branches: FilterQuery<IChatProjectDocument>[] = [
    { [sortBy]: { [op]: primary } },
    { [sortBy]: primary, _id: { [op]: id } },
  ];

  /**
   * Projects with no conversations have `lastConversationAt: null`, which sorts
   * after all dated projects in descending order. A `$lt: <date>` predicate does
   * not match null, so once the cursor moves past the dated projects we must
   * include the null bucket explicitly, otherwise empty projects never paginate.
   */
  if (sortBy === 'lastConversationAt' && sortDirection === 'desc' && primary instanceof Date) {
    branches.push({ lastConversationAt: null } as FilterQuery<IChatProjectDocument>);
  }

  return { $or: branches } as FilterQuery<IChatProjectDocument>;
}

function visibleProjectConversationFilter(
  user: string,
  projectId: string,
): FilterQuery<IConversation> {
  return {
    $and: [
      { user, chatProjectId: projectId },
      { $or: [{ isArchived: false }, { isArchived: { $exists: false } }] },
      buildRetentionVisibilityFilter<IConversation>(),
    ],
  } as FilterQuery<IConversation>;
}

function projectStatsSnapshotFilter(
  snapshot: ProjectStatsSnapshot,
): FilterQuery<IChatProjectDocument> {
  return {
    conversationCount:
      snapshot.conversationCount === undefined ? { $exists: false } : snapshot.conversationCount,
    lastConversationAt:
      snapshot.lastConversationAt === undefined ? { $exists: false } : snapshot.lastConversationAt,
    lastConversationId:
      snapshot.lastConversationId === undefined ? { $exists: false } : snapshot.lastConversationId,
  };
}

export async function refreshChatProjectStatsForUser(
  mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
): Promise<IChatProject | null> {
  if (!isValidObjectIdString(projectId)) {
    return null;
  }

  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const projectFilter = { _id: new mongoose.Types.ObjectId(projectId), user };
  const conversationFilter = visibleProjectConversationFilter(user, projectId);

  for (let attempt = 0; attempt < PROJECT_STATS_REFRESH_MAX_ATTEMPTS; attempt++) {
    const snapshot = await ChatProject.findOne(projectFilter)
      .select('conversationCount lastConversationAt lastConversationId')
      .lean<ProjectStatsSnapshot>();
    if (!snapshot) {
      return null;
    }

    const [conversationCount, latestConversation] = await Promise.all([
      Conversation.countDocuments(conversationFilter),
      Conversation.findOne(conversationFilter)
        .select('conversationId updatedAt createdAt')
        .sort({ updatedAt: -1, _id: -1 })
        .lean<IConversation>(),
    ]);

    const updatedProject = await ChatProject.findOneAndUpdate(
      { ...projectFilter, ...projectStatsSnapshotFilter(snapshot) },
      {
        $set: {
          conversationCount,
          lastConversationAt:
            latestConversation?.updatedAt ?? latestConversation?.createdAt ?? null,
          lastConversationId: latestConversation?.conversationId ?? null,
        },
      },
      { new: true },
    ).lean<IChatProject>();
    if (updatedProject) {
      return updatedProject;
    }
  }

  logger.warn('[refreshChatProjectStatsForUser] Stats changed during every refresh attempt', {
    user,
    projectId,
  });
  throw new Error('Failed to refresh chat project stats after concurrent updates');
}

export async function updateChatProjectLastConversationForUser(
  mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
  conversation: Pick<IConversation, 'conversationId' | 'createdAt' | 'updatedAt'>,
  incrementCount = false,
): Promise<void> {
  if (!isValidObjectIdString(projectId) || !conversation.conversationId) {
    return;
  }

  const lastConversationAt = conversation.updatedAt ?? conversation.createdAt ?? new Date();
  const lastConversationFields = {
    lastConversationAt,
    lastConversationId: conversation.conversationId,
  };
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const projectFilter = { _id: new mongoose.Types.ObjectId(projectId), user };
  const activityFilter = {
    ...projectFilter,
    $or: [{ lastConversationAt: null }, { lastConversationAt: { $lte: lastConversationAt } }],
  };

  if (!incrementCount) {
    await ChatProject.updateOne(activityFilter, { $set: lastConversationFields });
  } else {
    /**
     * A refresh may already have counted this conversation, or a newer reply may own the
     * activity pointer. Recount after a lost conditional update rather than double-counting
     * membership or walking the pointer backwards.
     */
    const incremented = await ChatProject.updateOne(
      { ...activityFilter, lastConversationId: { $ne: conversation.conversationId } },
      { $set: lastConversationFields, $inc: { conversationCount: 1 } },
    );
    if ((incremented.matchedCount ?? 0) === 0) {
      await refreshChatProjectStatsForUser(mongoose, user, projectId);
      return;
    }
  }
  /**
   * The chat can stop being visible while this pointer write is in flight: an archive-all
   * sweep, a single archive from another tab, or a retention flip, each of which has
   * already run its own stats refresh by the time this lands, leaving the project
   * advertising activity on a chat its workspace hides. Checking first would only move
   * that race earlier, so the pointer is verified after it is written and the project
   * recomputed when the chat it names turns out to be hidden. A sweep that lands later
   * still refreshes the project itself, and `refreshChatProjectStatsForUser` compare-and-
   * sets, so it cannot commit a count it read before this write. The read is a point
   * lookup on the unique `conversationId, user` index.
   */
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const stillVisible = await Conversation.exists({
    ...visibleProjectConversationFilter(user, projectId),
    conversationId: conversation.conversationId,
  });
  if (!stillVisible) {
    await refreshChatProjectStatsForUser(mongoose, user, projectId);
  }
}

export function createChatProjectMethods(mongoose: typeof import('mongoose')): ChatProjectMethods {
  async function createChatProject(
    user: string,
    input: CreateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const sanitized = sanitizeProjectInput(input, limits);
    if (!sanitized.name) {
      throw new Error('Project name is required');
    }
    if (sanitized.parentProjectId) {
      await assertChatProjectParent(ChatProject, user, sanitized.parentProjectId);
    }

    const project = await ChatProject.create({
      ...sanitized,
      ...(input.firstBrief === true && { firstBriefUntil: new Date(Date.now() + FIRST_BRIEF_MS) }),
      user,
      conversationCount: 0,
      lastConversationAt: null,
      lastConversationId: null,
    });
    return project.toObject() as IChatProject;
  }

  /** TENANT-ONLY: the project as its readers have it: the owner's own, or one shared with them, which then says how (`access`). */
  /** Whether a team holds the project, where the installation has teams. */
  async function isTeamProject(projectId: string): Promise<boolean> {
    if (!teamsHeldOn()) {
      return false;
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return (
      (await AclEntry.exists({
        resourceType: ResourceType.PROJECT,
        resourceId: new mongoose.Types.ObjectId(projectId),
        principalType: PrincipalType.TEAM,
      })) != null
    );
  }

  const versions = () => mongoose.models.VeraProjectVersion as Model<IProjectVersion>;

  /**
   * A write of a team's project's instructions, with the text it replaces kept: recorded first, so no change goes without
   * it, and taken back when the write finds nothing to change. The newest `INSTRUCTION_HISTORY_MAX` of a project stay.
   */
  async function keepingVersion<T>(
    { projectId, owner, by, text }: { projectId: string; owner: string; by: string; text: string },
    write: () => Promise<T | null>,
  ): Promise<T | null> {
    const project = { projectId: new mongoose.Types.ObjectId(projectId), user: owner };
    /* The record is the project's owner's, whoever makes the change, once their grant was found: an insert runs as them. */
    const version = await runAsPerson(owner, () =>
      versions().create({ ...project, by, at: new Date(), text }),
    );
    const takeBack = () => versions().deleteOne({ ...project, _id: version._id });
    let changed: T | null;
    try {
      changed = await write();
    } catch (error) {
      await takeBack();
      throw error;
    }
    if (changed == null) {
      await takeBack();
      return null;
    }
    /* The change is made: a trim that fails leaves one version more, which the next change removes. */
    try {
      const older = await versions()
        .find(project)
        .sort({ at: -1, _id: -1 })
        .skip(INSTRUCTION_HISTORY_MAX)
        .select('_id')
        .lean<Array<Pick<IProjectVersion, '_id'>>>();
      if (older.length > 0) {
        await versions().deleteMany({ ...project, _id: { $in: older.map((each) => each._id) } });
      }
    } catch (error) {
      logger.warn('[chatProject] Could not trim the instruction versions', error);
    }
    return changed;
  }

  /**
   * Whose the project is, where `user`, who does not own it, may change its instructions: only through a team they are in now
   * that holds it with edit. A grant by name or by role never gives this, whatever else is granted.
   */
  async function instructorOf(user: string, projectId: string): Promise<{ owner: string } | null> {
    const owner = (await openChatProjects(mongoose, user)).get(projectId)?.owner;
    if (!owner || !teamsHeldOn()) {
      return null;
    }
    const User = mongoose.models.User as Model<TeamAccount>;
    const account = await User.findById(user).select(TEAM_ACCOUNT_FIELDS).lean<TeamAccount>();
    const teams = await teamIdsOf(mongoose, user, account);
    if (teams.length === 0) {
      return null;
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const held = await AclEntry.exists({
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      principalType: PrincipalType.TEAM,
      principalId: { $in: teams },
      permBits: { $in: permissionBitSupersets(PermissionBits.EDIT) },
    });
    return held == null ? null : { owner };
  }

  /** Whether the owner has versions to see: a team holds the project, or one did and left some. */
  async function hasHistory(user: string, projectId: string): Promise<boolean> {
    if (!teamsHeldOn()) {
      return false;
    }
    return (
      (await isTeamProject(projectId)) ||
      (await versions().exists({
        projectId: new mongoose.Types.ObjectId(projectId),
        user,
      })) != null
    );
  }

  /** Whether `user` manages the team that owns this record; nothing is read for a record no team owns. */
  const managesRecord = async (user: string, record: IChatProject): Promise<boolean> =>
    record.teamId != null && (await managedTeamIds(mongoose, user)).has(String(record.teamId));

  /**
   * The record `user` may do an owner's things to: their own, or one a team they manage owns, then left open to them for it.
   * A record a team owns is never its `user`'s by name, so every filter made from the answer pins `teamId` too.
   */
  async function getManagedChatProject(
    user: string,
    projectId: string,
  ): Promise<IChatProject | null> {
    const own = await getOwnedChatProject(user, projectId);
    if (own || !teamsHeldOn() || !isValidObjectIdString(projectId)) {
      return own;
    }
    const owner = (await openChatProjects(mongoose, user)).get(projectId)?.owner;
    if (!owner) {
      return null;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const pass = passOf('project', { _id: projectId, user: owner });
    const record = await readThrough(pass, () =>
      ChatProject.findById(projectId).lean<IChatProject>(),
    );
    if (!record || !(await managesRecord(user, record))) {
      return null;
    }
    leaveOpen(pass, PermissionBits.EDIT | PermissionBits.DELETE);
    return record;
  }

  /** A record written for somebody it did not come from: the activity on it is `user`'s own, never the other person's. */
  async function asManaged(user: string, record: IChatProject | null) {
    return record == null || record.user === user
      ? record
      : { ...record, ...(await ownActivity(user, record)) };
  }

  async function getChatProject(user: string, projectId: string): Promise<IChatProject | null> {
    const own = await getOwnedChatProject(user, projectId);
    if (own) {
      return (await hasHistory(user, projectId)) ? { ...own, instructionsTeam: true } : own;
    }
    const grant = (await openChatProjects(mongoose, user)).get(projectId);
    if (!grant) {
      return null;
    }
    const { access, owner } = grant;
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const pass = passOf('project', { _id: projectId, user: owner });
    const project = await readThrough(pass, () =>
      ChatProject.findById(projectId).lean<IChatProject>(),
    );
    if (!project) {
      return null;
    }
    const manages = await managesRecord(user, project);
    const role = projectRoleOf(user, project, { grant: access, manages });
    if (!role) {
      return null;
    }
    /* A chat turn of a member reads the record again (its plan, its context). */
    leaveOpen(pass);
    /* A manager is answered as an owner is, with no `access`; the activity is their own all the same. */
    /* A team's project sits in nobody's tree. */
    if (project.teamId != null) {
      delete project.parentProjectId;
    }
    if (role === 'manager') {
      return {
        ...project,
        ...(await ownActivity(user, project)),
        ...((await hasHistory(String(project.user), projectId)) ? { instructionsTeam: true } : {}),
      } as IChatProject;
    }
    /** The owner's activity, older tags, tracker links and first question are theirs: a member gets their own activity alone. */
    const { trackerLinks: _links, firstBriefUntil: _until, ...record } = project;
    return {
      ...record,
      ...(await ownActivity(user, project)),
      access: role,
      ...((await instructorOf(user, projectId)) ? { instructionsTeam: true } : {}),
    } as IChatProject;
  }

  /** An editor's change to the instructions of a team's project, against the revision they read. */
  async function editSharedInstructions(
    user: string,
    projectId: string,
    input: { instructions: string; contextRevision: number },
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null> {
    const grant = await instructorOf(user, projectId);
    if (!grant) {
      return null;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    /* The record is another person's: the grant to edit it was just found. */
    leaveOpen(passOf('project', { _id: projectId, user: grant.owner }), PermissionBits.EDIT);
    const filter = { _id: new mongoose.Types.ObjectId(projectId), user: grant.owner };
    const before = await ChatProject.findOne(filter)
      .select('instructions contextRevision')
      .lean<IChatProject>();
    if (!before) {
      return null;
    }
    const instructions = validateProjectInstructions(input.instructions, limits);
    if ((before.contextRevision ?? 0) !== input.contextRevision) {
      throw new Error(CHAT_PROJECT_CONFLICT);
    }
    if ((before.instructions ?? '') !== instructions) {
      const change = {
        projectId,
        owner: grant.owner,
        by: user,
        text: before.instructions ?? '',
      };
      const changed = await keepingVersion(change, async () => {
        const result = await ChatProject.updateOne(
          { ...filter, contextRevision: before.contextRevision },
          { $set: { instructions }, $inc: { contextRevision: 1 } },
          { runValidators: true },
        );
        return result.matchedCount === 0 ? null : result;
      });
      if (!changed) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
    }
    return getChatProject(user, projectId);
  }

  /**
   * The kept changes of a project's instructions, newest first, and whether a team holds it; null for whoever may not change
   * the instructions.
   */
  async function getInstructionHistory(
    user: string,
    projectId: string,
  ): Promise<{ changes: InstructionChange[]; teamHeld: boolean } | null> {
    const own = await getManagedChatProject(user, projectId);
    const owner = own ? String(own.user) : (await instructorOf(user, projectId))?.owner;
    if (!owner) {
      return null;
    }
    const kept = await readThrough(passOf('project', { _id: projectId, user: owner }), () =>
      versions()
        .find({ projectId: new mongoose.Types.ObjectId(projectId), user: owner })
        .sort({ at: -1, _id: -1 })
        .limit(INSTRUCTION_HISTORY_MAX)
        .lean<IProjectVersion[]>(),
    );
    return {
      changes: kept.map(({ by, at, text }) => ({ by, at, text })),
      teamHeld: await isTeamProject(projectId),
    };
  }

  /** Empties the versions of a project, nothing else; false for anybody but its owner or manager. */
  async function clearInstructionHistory(user: string, projectId: string): Promise<boolean> {
    const record = await getManagedChatProject(user, projectId);
    if (!record) {
      return false;
    }
    await versions().deleteMany({
      projectId: new mongoose.Types.ObjectId(projectId),
      user: String(record.user),
    });
    return true;
  }

  /** What a member's copy of a record says of its chats: their own, never the owner's. */
  async function ownActivity(user: string, project: Pick<IChatProject, '_id' | 'createdAt'>) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const filter = visibleProjectConversationFilter(user, String(project._id));
    const [conversationCount, latest] = await Promise.all([
      Conversation.countDocuments(filter),
      Conversation.findOne(filter)
        .sort({ updatedAt: -1 })
        .select('conversationId updatedAt')
        .lean<Pick<IConversation, 'conversationId' | 'updatedAt'>>(),
    ]);
    return {
      conversationCount,
      lastConversationAt: latest?.updatedAt ?? null,
      lastConversationId: latest?.conversationId ?? null,
      updatedAt: latest?.updatedAt ?? project.createdAt,
    };
  }

  /** The person's own project: what a write of the record starts from. */
  async function getOwnedChatProject(
    user: string,
    projectId: string,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const record = await ChatProject.findOne({
      _id: new mongoose.Types.ObjectId(projectId),
      user,
    }).lean<IChatProject>();
    return record?.teamId == null || !teamsHeldOn() ? record : null;
  }

  /**
   * The tracker links on the record, for whoever reads the project: a member's copy of it carries none, and they read each
   * one's work with their own connectors. Read from the record itself, whoever it came from.
   */
  async function getChatProjectTrackerLinks(
    user: string,
    projectId: string,
  ): Promise<NonNullable<IChatProject['trackerLinks']>> {
    const own = await getOwnedChatProject(user, projectId);
    if (own) {
      return own.trackerLinks ?? [];
    }
    const owner = isValidObjectIdString(projectId)
      ? (await openChatProjects(mongoose, user)).get(projectId)?.owner
      : undefined;
    if (!owner) {
      return [];
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const record = await readThrough(passOf('project', { _id: projectId, user: owner }), () =>
      ChatProject.findById(projectId).select('trackerLinks').lean<IChatProject>(),
    );
    return record?.trackerLinks ?? [];
  }

  /** A member opened the project: its dot goes. Kept on the record, moving neither it nor its date. */
  async function markChatProjectSeen(
    user: string,
    projectId: string,
    owner: string,
  ): Promise<void> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    await readThrough(passOf('project', { _id: projectId, user: owner }), async () => {
      const at = new Date();
      const again = await ChatProject.updateOne(
        { _id: projectId, 'seenBy.user': user },
        { $set: { 'seenBy.$.at': at } },
        { timestamps: false },
      );
      if (again.matchedCount > 0) {
        return;
      }
      await ChatProject.updateOne(
        { _id: projectId, 'seenBy.user': { $ne: user } },
        { $push: { seenBy: { $each: [{ user, at }], $slice: -SEEN_BY_MAX } } },
        { timestamps: false },
      );
    });
  }

  async function listChatProjects(
    user: string,
    options: ListChatProjectsOptions = {},
  ): Promise<ListChatProjectsResult> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const limit = normalizeLimit(options.limit);
    const sortBy = normalizeSortBy(options.sortBy);
    const sortDirection = normalizeSortDirection(options.sortDirection);
    const sortOrder: SortOrder = sortDirection === 'asc' ? 1 : -1;
    const grants = await openChatProjects(mongoose, user, { news: true });
    const shared = new Map([...grants].map(([id, grant]) => [id, grant.access]));
    for (const [id, { owner }] of grants) {
      leaveOpen(passOf('project', { _id: id, user: owner }));
    }
    const filters: FilterQuery<IChatProjectDocument>[] = [
      shared.size === 0
        ? { user, ...heldByNoTeam() }
        : {
            $or: [
              { user, ...heldByNoTeam() },
              { _id: { $in: [...shared.keys()].map((id) => new mongoose.Types.ObjectId(id)) } },
            ],
          },
    ];

    if (options.search?.trim()) {
      const searchRegex = { $regex: escapeRegExp(options.search.trim()), $options: 'i' };
      filters.push({ $or: [{ name: searchRegex }, { description: searchRegex }] });
    }

    const cursorFilter = createCursorFilter(
      mongoose,
      parseCursor(options.cursor),
      sortBy,
      sortDirection,
    );
    const query =
      filters.length === 1 ? filters[0] : ({ $and: filters } as FilterQuery<IChatProjectDocument>);
    /** Sorting and paging see nothing of another person's activity: it is blanked before either. */
    const mine = (field: string, otherwise: unknown) => ({
      $cond: [{ $eq: ['$user', user] }, `$${field}`, otherwise],
    });
    const mask =
      shared.size === 0
        ? []
        : [
            {
              $addFields: {
                conversationCount: mine('conversationCount', 0),
                lastConversationAt: mine('lastConversationAt', null),
                lastConversationId: mine('lastConversationId', null),
                updatedAt: mine('updatedAt', '$createdAt'),
              },
            },
          ];
    const projects = await ChatProject.aggregate<ProjectLean>([
      { $match: query },
      ...mask,
      ...(cursorFilter ? [{ $match: cursorFilter }] : []),
      { $sort: { [sortBy]: sortOrder, _id: sortOrder } },
      { $limit: limit + 1 },
      {
        $project: {
          name: 1,
          description: 1,
          user: 1,
          teamId: 1,
          tenantId: 1,
          parentProjectId: 1,
          voice: 1,
          conversationCount: 1,
          lastConversationAt: 1,
          lastConversationId: 1,
          createdAt: 1,
          updatedAt: 1,
          contextRevision: 1,
          hasInstructions: { $ne: [{ $ifNull: ['$instructions', ''] }, ''] },
          fileCount: { $size: { $ifNull: ['$file_ids', []] } },
          /* The asker's own opening alone. */
          opened: {
            $filter: { input: { $ifNull: ['$seenBy', []] }, cond: { $eq: ['$$this.user', user] } },
          },
        },
      },
    ]);

    let nextCursor: string | null = null;
    if (projects.length > limit) {
      projects.pop();
      const lastProject = projects[projects.length - 1];
      if (lastProject) {
        nextCursor = encodeCursor(lastProject, sortBy);
      }
    }

    /* Read only where the page holds a record a team owns. */
    const managedTeams = projects.some((project) => project.teamId != null)
      ? await managedTeamIds(mongoose, user)
      : undefined;
    for (const project of projects) {
      const opened = project.opened?.[0]?.at?.getTime() ?? 0;
      delete project.opened;
      /* The person's own project given to a team of theirs is listed under it too. */
      const team = grants.get(String(project._id))?.team;
      if (team != null) {
        project.team = team;
      }
      const role = projectRoleOf(user, project, {
        grant: shared.get(String(project._id)),
        manages: project.teamId != null && managedTeams?.has(String(project.teamId)),
      });
      if (project.teamId != null) {
        delete project.parentProjectId;
      }
      if (role !== 'owner') {
        if (role !== 'manager') {
          project.access = shared.get(String(project._id));
        }
        const news = grants.get(String(project._id))?.news;
        /* Whoever runs it has no dot: nothing marks it opened for them. */
        if (role !== 'manager' && news != null && news > opened) {
          project.unseen = true;
        }
        Object.assign(project, await ownActivity(user, project));
      }
    }
    if (!options.cursor && !options.search?.trim()) {
      await leaveUnreachableProjects(mongoose, user, shared);
    }
    const grouped = [...grants.values()].some((grant) => grant.team != null);
    return { projects, nextCursor, ...(grouped ? { grouped } : {}) };
  }

  async function updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }

    /* With teams off nothing is read first: the filter itself keeps a team's record from its `user`. */
    const managed = teamsHeldOn() ? await getManagedChatProject(user, projectId) : undefined;
    if (managed === null) {
      return null;
    }
    const owner = managed ? String(managed.user) : user;
    const teamId = managed?.teamId ?? null;
    const pinned = teamsHeldOn() ? { teamId } : {};
    /* Where it sits is in its `user`'s own tree, which a team's project is no part of. */
    if (teamId != null && input.parentProjectId !== undefined) {
      throw new ChatProjectParentError('not_found');
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const update: Partial<
      Pick<
        IChatProject,
        | 'name'
        | 'description'
        | 'instructions'
        | 'modelOverride'
        | 'parentProjectId'
        | 'voice'
        | 'memoryTags'
        | 'trackerLinks'
      >
    > = {};
    const unset: Record<string, 1> = {};
    const { maxDescriptionLength } = resolveChatProjectLimits(limits);
    if (typeof input.name === 'string') {
      const name = input.name.trim().slice(0, MAX_CHAT_PROJECT_NAME_LENGTH);
      if (!name) {
        throw new Error('Project name is required');
      }
      update.name = name;
    }
    if (input.description !== undefined) {
      update.description = input.description?.trim().slice(0, maxDescriptionLength) ?? '';
    }

    if (input.modelOverride === null) {
      unset.modelOverride = 1;
    } else if (typeof input.modelOverride === 'string') {
      const modelOverride = input.modelOverride.trim().slice(0, MAX_MODEL_OVERRIDE_LENGTH);
      if (modelOverride) {
        update.modelOverride = modelOverride;
      } else {
        unset.modelOverride = 1;
      }
    }

    if (input.trackerLinks !== undefined) {
      update.trackerLinks = input.trackerLinks;
    }

    if (input.memoryTags !== undefined) {
      update.memoryTags = cleanMemoryTags(input.memoryTags);
    }
    if (update.name !== undefined) {
      /** A renamed project keeps what its old name tagged. */
      const before = await getManagedChatProject(user, projectId);
      if (
        before &&
        projectMemoryTag(before.name, projectId) !== projectMemoryTag(update.name, projectId)
      ) {
        update.memoryTags = cleanMemoryTags([
          projectMemoryTag(before.name, projectId),
          ...(update.memoryTags ?? before.memoryTags ?? []),
        ]);
      }
    }
    if (input.voice === null) {
      unset.voice = 1;
    } else if (typeof input.voice === 'string' && input.voice !== '') {
      update.voice = input.voice;
    }
    if (input.parentProjectId === null) {
      unset.parentProjectId = 1;
    } else if (typeof input.parentProjectId === 'string') {
      await assertChatProjectParent(ChatProject, user, input.parentProjectId, projectId);
      update.parentProjectId = input.parentProjectId;
    }

    const ownerFilter = { _id: new mongoose.Types.ObjectId(projectId), user: owner, ...pinned };
    const expected = input.contextRevision;
    const hasExpected = typeof expected === 'number' && Number.isInteger(expected);
    const filter = hasExpected ? { ...ownerFilter, contextRevision: expected } : ownerFilter;
    const conflictOrNull = async (): Promise<IChatProject | null> => {
      if (!hasExpected) {
        return null;
      }
      const current = await getManagedChatProject(user, projectId);
      if (current) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
      return null;
    };
    if (input.instructions !== undefined) {
      const instructions = validateProjectInstructions(input.instructions, limits);
      /* A team's project keeps what a change replaces: read first, and written only over what was read. */
      const before = (await isTeamProject(projectId))
        ? await getManagedChatProject(user, projectId)
        : null;
      if (before && hasExpected && (before.contextRevision ?? 0) !== expected) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
      const write = () =>
        ChatProject.findOneAndUpdate(
          {
            ...filter,
            ...(before && !hasExpected ? { contextRevision: before.contextRevision } : {}),
            instructions: instructions === '' ? { $nin: ['', null] } : { $ne: instructions },
          },
          {
            $set: { ...update, instructions },
            $inc: { contextRevision: 1 },
            ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
          },
          { new: true, runValidators: true },
        ).lean<IChatProject>();
      const changed = before
        ? await keepingVersion(
            { projectId, owner, by: user, text: before.instructions ?? '' },
            async () => await write(),
          )
        : await write();
      if (changed) {
        return asManaged(user, changed);
      }
      /* The text this write was made over changed under it: nothing is written, the rest of the request neither. */
      if (before && (before.instructions ?? '') !== instructions) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
    }
    if (Object.keys(update).length === 0 && Object.keys(unset).length === 0) {
      const current = await getManagedChatProject(user, projectId);
      if (current && hasExpected && current.contextRevision !== expected) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
      return asManaged(user, current);
    }
    const saved = await ChatProject.findOneAndUpdate(
      filter,
      {
        ...(Object.keys(update).length > 0 || Object.keys(unset).length === 0
          ? { $set: update }
          : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { new: true, runValidators: true },
    ).lean<IChatProject>();
    return saved ? asManaged(user, saved) : conflictOrNull();
  }

  async function addChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null> {
    const { maxFiles } = resolveChatProjectLimits(limits);
    const project = await getManagedChatProject(user, projectId);
    if (!project) {
      return null;
    }
    if (!fileId || typeof fileId !== 'string' || fileId.length > 128) {
      throw new Error('Project file unavailable');
    }
    /* The record's own filter, never the asking person's name: a team's record is a manager's to write. */
    const record = {
      _id: project._id,
      user: String(project.user),
      teamId: project.teamId ?? null,
    };
    const alreadyAttached = project.file_ids?.includes(fileId) === true;
    if (!alreadyAttached && (project.file_ids?.length ?? 0) >= maxFiles) {
      throw new Error('Project file limit reached');
    }

    const File = mongoose.models.File as Model<IMongoFile>;
    const file = await File.findOne({
      file_id: fileId,
      user,
      tenantId: project.tenantId ?? null,
      context: FileContext.message_attachment,
      $and: [
        { $or: [{ embedded: true }, { 'metadata.searchDestination': true }] },
        { $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }] },
      ],
    })
      .select('_id file_id expiresAt temp_file_id')
      .lean();
    if (!file) {
      throw new Error('Project file unavailable');
    }

    const released = await File.updateOne(
      { _id: file._id, file_id: fileId, user, tenantId: project.tenantId ?? null },
      { $unset: { expiresAt: '', temp_file_id: '' } },
      { timestamps: false },
    );
    if (released.matchedCount === 0) {
      throw new Error('Project file unavailable');
    }
    const restoreTemporaryHold = async (): Promise<void> => {
      const hold = {
        ...(file.expiresAt != null ? { expiresAt: file.expiresAt } : {}),
        ...(file.temp_file_id != null ? { temp_file_id: file.temp_file_id } : {}),
      };
      if (Object.keys(hold).length === 0) {
        return;
      }
      try {
        await File.updateOne({ _id: file._id, user }, { $set: hold }, { timestamps: false });
      } catch (error) {
        logger.warn('[chatProject] Failed to restore temporary file hold', error);
      }
    };

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    /** A file deleted between the release and the attach has already run its project
     *  cleanup, so the reference added after it would dangle; take it back out. */
    const dropIfFileDeleted = async (attached: IChatProject): Promise<IChatProject> => {
      if (await File.exists({ _id: file._id, user })) {
        return attached;
      }
      await ChatProject.updateOne(
        { ...record, file_ids: fileId },
        { $pull: { file_ids: fileId }, $inc: { contextRevision: 1 } },
      );
      throw new Error('Project file unavailable');
    };
    try {
      const updated = await ChatProject.findOneAndUpdate(
        {
          ...record,
          file_ids: { $ne: fileId },
          [`file_ids.${maxFiles - 1}`]: { $exists: false },
        },
        { $addToSet: { file_ids: fileId }, $inc: { contextRevision: 1 } },
        { new: true, runValidators: true },
      ).lean<IChatProject>();
      if (updated) {
        return await asManaged(user, await dropIfFileDeleted(updated));
      }
      const current = await getManagedChatProject(user, projectId);
      if (current?.file_ids?.includes(fileId)) {
        return asManaged(user, current);
      }
      await restoreTemporaryHold();
      if (!current) {
        return null;
      }
    } catch (error) {
      await restoreTemporaryHold();
      throw error;
    }
    throw new Error('Project file limit reached');
  }

  async function removeChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }
    const managed = teamsHeldOn() ? await getManagedChatProject(user, projectId) : undefined;
    if (managed === null) {
      return null;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = await ChatProject.findOneAndUpdate(
      {
        _id: new mongoose.Types.ObjectId(projectId),
        user: managed ? String(managed.user) : user,
        ...(teamsHeldOn() ? { teamId: managed?.teamId ?? null } : {}),
        file_ids: fileId,
      },
      { $pull: { file_ids: fileId }, $inc: { contextRevision: 1 } },
      { new: true },
    ).lean<IChatProject>();
    return asManaged(user, project ?? (await getManagedChatProject(user, projectId)));
  }

  async function unbindChatProjectsVoice(user: string, voice: string): Promise<void> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    await ChatProject.updateMany({ user, voice, teamId: null }, { $unset: { voice: 1 } });
  }

  async function deleteChatProject(
    user: string,
    projectId: string,
  ): Promise<DeleteChatProjectResult> {
    if (!isValidObjectIdString(projectId)) {
      return { deletedCount: 0, modifiedCount: 0 };
    }

    const managed = teamsHeldOn() ? await getManagedChatProject(user, projectId) : undefined;
    if (managed === null) {
      return { deletedCount: 0, modifiedCount: 0 };
    }
    const owner = managed ? String(managed.user) : user;
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const projectFilter = {
      _id: new mongoose.Types.ObjectId(projectId),
      user: owner,
      ...(teamsHeldOn() ? { teamId: managed?.teamId ?? null } : {}),
    };
    const project = await ChatProject.findOne(projectFilter)
      .select('_id parentProjectId')
      .lean<IChatProject>();
    if (!project) {
      return { deletedCount: 0, modifiedCount: 0 };
    }

    /** TENANT-ONLY: its sub-projects move up to where it sat, keeping their pages and chats. */
    const moveUp = () =>
      ChatProject.updateMany(
        { user: owner, parentProjectId: projectId, ...heldByNoTeam() },
        project.parentProjectId
          ? { $set: { parentProjectId: project.parentProjectId } }
          : { $unset: { parentProjectId: '' } },
      );
    /* Records of another person's tree, for a manager: moved as theirs. */
    await (owner === user ? moveUp() : runAsPerson(owner, moveUp));

    await unshareChatProjects(mongoose, [projectId]);
    /** The chats of whoever it was shared with leave it too. */
    const conversationResult = await installationWork('grant-change', () =>
      Conversation.updateMany({ chatProjectId: projectId }, { $unset: { chatProjectId: '' } }),
    );
    await versions().deleteMany({ projectId: projectFilter._id, user: owner });
    const deleteResult = await ChatProject.deleteOne(projectFilter);

    return {
      deletedCount: deleteResult.deletedCount ?? 0,
      modifiedCount: conversationResult.modifiedCount ?? 0,
    };
  }

  /** Account erasure: the user's conversations are deleted first, so no chat keeps a pointer. */
  async function deleteUserChatProjects(user: string): Promise<number> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const ids = (
      await ChatProject.find({ user, teamId: null }).select('_id').lean<Array<{ _id: unknown }>>()
    ).map((project) => String(project._id));
    if (ids.length > 0) {
      await unshareChatProjects(mongoose, ids);
      await Conversation.updateMany(
        { chatProjectId: { $in: ids } },
        { $unset: { chatProjectId: '' } },
      );
    }
    /* What a team owns stays, with what its instructions said before. */
    /* All of theirs but a team's: one whose project a racing delete already took is in no list of ids. */
    const teamOwned = await ChatProject.find({ user, teamId: { $ne: null } }).distinct('_id');
    await versions().deleteMany({ user, projectId: { $nin: teamOwned } });
    const result = await ChatProject.deleteMany({ user, teamId: null });
    return result.deletedCount ?? 0;
  }

  async function assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversation = await Conversation.findOne({ user, conversationId }).lean<IConversation>();
    if (!conversation) {
      return null;
    }

    const normalizedProjectId = projectId || null;
    if (normalizedProjectId) {
      if (!isValidObjectIdString(normalizedProjectId)) {
        throw new Error('Project not found');
      }
      if (!(await getChatProject(user, normalizedProjectId))) {
        throw new Error('Project not found');
      }
    }

    const previousProjectId = conversation.chatProjectId ?? null;
    const update =
      normalizedProjectId == null
        ? { $unset: { chatProjectId: '' } }
        : { $set: { chatProjectId: normalizedProjectId } };
    const updatedConversation = await Conversation.findOneAndUpdate(
      { user, conversationId },
      update,
      { new: true },
    ).lean<IConversation>();

    if (!updatedConversation) {
      return null;
    }

    const projectIds = new Set(
      [previousProjectId, normalizedProjectId].filter((id): id is string => Boolean(id)),
    );
    await Promise.all(
      [...projectIds].map((id) => refreshChatProjectStatsForUser(mongoose, user, id)),
    );

    return {
      conversation: updatedConversation,
      previousProjectId,
      projectId: normalizedProjectId,
    };
  }

  return {
    /** TENANT-ONLY: a write that places a project in the tree waits for the person's other one. */
    createChatProject: (user, input, limits) =>
      input.parentProjectId
        ? oneMoveAtATime(user, () => createChatProject(user, input, limits))
        : createChatProject(user, input, limits),
    getChatProject,
    listChatProjects,
    markChatProjectSeen,
    getChatProjectTrackerLinks,
    editSharedInstructions,
    getInstructionHistory,
    clearInstructionHistory,
    updateChatProject: (user, projectId, input, limits) =>
      input.parentProjectId
        ? oneMoveAtATime(user, () => updateChatProject(user, projectId, input, limits))
        : updateChatProject(user, projectId, input, limits),
    deleteChatProject,
    unbindChatProjectsVoice,
    deleteUserChatProjects,
    addChatProjectFile,
    removeChatProjectFile,
    assignConversationToProject,
  };
}
