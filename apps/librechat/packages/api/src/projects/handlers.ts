import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
} from 'librechat-data-provider';
import {
  DEFAULT_AVAILABLE_PROJECT_FILES_LIMIT,
  InvalidAvailableProjectFilesCursorError,
  MAX_AVAILABLE_PROJECT_FILES_LIMIT,
  parseAvailableProjectFilesCursor,
  logger,
  isValidObjectIdString,
  ChatProjectParentError,
} from '@librechat/data-schemas';
import type {
  AppConfig,
  AvailableProjectFilesOptions,
  AvailableProjectFilesResult,
  ChatProjectMethods,
  ChatProjectSortBy,
  ChatProjectSortDirection,
  CreateChatProjectInput,
  UpdateChatProjectInput,
} from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { GetProjectFiles } from './resources';
import { toRuntimeFile, listChatProjectFileViews } from './resources';
import { normalizeLimit, queryString } from '~/utils';
import { isSameChatProjectTenant } from './context';

const CHAT_PROJECT_CONFLICT = 'Project revision conflict';
const PROJECT_NOT_FOUND = 'Project not found';
const CONVERSATION_NOT_FOUND = 'Conversation not found';
const PROJECT_FILE_UNAVAILABLE = 'Project file unavailable';
const PROJECT_FILE_LIMIT_REACHED = 'Project file limit reached';

const PROJECT_SORT_FIELDS = new Set<ChatProjectSortBy>(['name', 'createdAt', 'lastConversationAt']);

interface ProjectUser {
  id: string;
  tenantId?: string;
  _id?: {
    toString(): string;
  };
}
interface ProjectRequest extends Request {
  user?: ProjectUser;
  config?: AppConfig;
}

type ProjectHandlerDependencies = Pick<
  ChatProjectMethods,
  | 'listChatProjects'
  | 'markChatProjectSeen'
  | 'editSharedInstructions'
  | 'getInstructionHistory'
  | 'clearInstructionHistory'
  | 'createChatProject'
  | 'getChatProject'
  | 'updateChatProject'
  | 'deleteChatProject'
  | 'assignConversationToProject'
  | 'addChatProjectFile'
  | 'removeChatProjectFile'
> & {
  getProjectFiles: GetProjectFiles;
  getAvailableProjectFiles: (
    options: AvailableProjectFilesOptions,
  ) => Promise<AvailableProjectFilesResult>;
  /** TENANT-ONLY: the names of other people's accounts, for who made a change. */
  namesOf: (userIds: string[]) => Promise<Map<string, string>>;
};

/**
 * TENANT-ONLY: the head's own rule for who may pick which model, injected by the route (the allowed list lives in
 * the head's `tenantModel`, asked of the Settings service, not in this package). `null` accepts; a string is the refusal's message, in the person's language.
 */
export type ModelOverrideCheck = (
  req: Request,
  modelOverride: string,
) => string | null | Promise<string | null>;

interface ProjectHandlerOptions {
  checkModelOverride?: ModelOverrideCheck;
}

const getUserId = (req: ProjectRequest): string => req.user?.id ?? req.user?._id?.toString() ?? '';

const normalizeString = (value: string | null | undefined): string =>
  typeof value === 'string' ? value.trim() : '';

const parseAvailableProjectFilesLimit = (value: Request['query'][string]): number | null => {
  const raw = queryString(value);
  if (raw === undefined) {
    return DEFAULT_AVAILABLE_PROJECT_FILES_LIMIT;
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit <= MAX_AVAILABLE_PROJECT_FILES_LIMIT ? limit : null;
};

const normalizeSortBy = (value: Request['query'][string]): ChatProjectSortBy | undefined => {
  const sortBy = queryString(value);
  return PROJECT_SORT_FIELDS.has(sortBy as ChatProjectSortBy)
    ? (sortBy as ChatProjectSortBy)
    : undefined;
};

const normalizeSortDirection = (
  value: Request['query'][string],
): ChatProjectSortDirection | undefined => {
  const sortDirection = queryString(value);
  return sortDirection === 'asc' || sortDirection === 'desc' ? sortDirection : undefined;
};
/** TENANT-ONLY: a parent project id, `null` for the top, `undefined` when not sent, `false` when it is neither. */
const INVALID_PARENT = 'parentProjectId must be a project id or null';
const parseParent = (value: unknown): string | null | undefined | false => {
  if (value === undefined || value === null) {
    return value;
  }
  return typeof value === 'string' && isValidObjectIdString(value) ? value : false;
};

/** TENANT-ONLY: the response to a parent the record refuses, or null for any other error. */
const parentRefusal = (res: Response, error: unknown): Response | null =>
  error instanceof ChatProjectParentError
    ? res
        .status(400)
        .json({ error: error.message, code: `PROJECT_PARENT_${error.reason.toUpperCase()}` })
    : null;

/** TENANT-ONLY: a voice id, `null` to unbind, `undefined` when not sent, `false` when it is neither. */
const INVALID_VOICE = '`voice` must be an agent id or null';
const parseVoice = (value: unknown): string | null | undefined | false => {
  if (value === undefined || value === null) {
    return value;
  }
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)
    ? value
    : false;
};

const instructionValidationError = (
  value: unknown,
  maxInstructionsLength: number = MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
): string | null => {
  if (typeof value !== 'string') {
    return 'instructions must be a string';
  }
  if (value.length > maxInstructionsLength) {
    return `instructions must be at most ${maxInstructionsLength} characters`;
  }
  return null;
};
const createProjectInput = (
  req: ProjectRequest,
  maxInstructionsLength?: number,
  maxDescriptionLength: number = MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
): { input: CreateChatProjectInput; error?: never } | { input?: never; error: string } => {
  const name = normalizeString(req.body?.name);
  if (!name) {
    return { error: 'name is required' };
  }
  if (req.body?.instructions !== undefined) {
    const error = instructionValidationError(req.body.instructions, maxInstructionsLength);
    if (error) {
      return { error };
    }
  }
  const description = typeof req.body?.description === 'string' ? req.body.description : '';
  /* Refuse an over-long description rather than storing a silently shortened one, the way
   * instructions already answer. */
  if (description.trim().length > maxDescriptionLength) {
    return { error: `description must be at most ${maxDescriptionLength} characters` };
  }

  const parentProjectId = parseParent(req.body?.parentProjectId);
  if (parentProjectId === false) {
    return { error: INVALID_PARENT };
  }

  const voice = parseVoice(req.body?.voice);
  if (voice === false) {
    return { error: INVALID_VOICE };
  }

  return {
    input: {
      name,
      description,
      ...(voice && { voice }),
      ...(req.body?.instructions !== undefined && { instructions: req.body.instructions }),
      ...(parentProjectId && { parentProjectId }),
    },
  };
};

export function createProjectHandlers(
  deps: ProjectHandlerDependencies,
  options: ProjectHandlerOptions = {},
): {
  listProjects: (req: ProjectRequest, res: Response) => Promise<Response>;
  createProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  assignConversationToProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  getProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  markProjectSeen: (req: ProjectRequest, res: Response) => Promise<Response>;
  editInstructions: (req: ProjectRequest, res: Response) => Promise<Response>;
  instructionHistory: (req: ProjectRequest, res: Response) => Promise<Response>;
  clearInstructionHistory: (req: ProjectRequest, res: Response) => Promise<Response>;
  updateProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  deleteProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  listProjectFiles: (req: ProjectRequest, res: Response) => Promise<Response>;
  listAvailableProjectFiles: (req: ProjectRequest, res: Response) => Promise<Response>;
  addProjectFile: (req: ProjectRequest, res: Response) => Promise<Response>;
  removeProjectFile: (req: ProjectRequest, res: Response) => Promise<Response>;
} {
  async function listProjects(req: ProjectRequest, res: Response): Promise<Response> {
    try {
      const result = await deps.listChatProjects(getUserId(req), {
        cursor: queryString(req.query.cursor),
        limit: normalizeLimit(req.query.limit),
        sortBy: normalizeSortBy(req.query.sortBy),
        sortDirection: normalizeSortDirection(req.query.sortDirection),
        search: queryString(req.query.search),
      });
      return res.status(200).json(result);
    } catch (error) {
      logger.error('[projects] Error listing projects', error);
      return res.status(500).json({ error: 'Error listing projects' });
    }
  }

  /** A change to the instructions of a team's project by whoever may edit them there: its owner or an editor. */
  async function editInstructions(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    const { instructions, contextRevision } = req.body ?? {};
    const maxLength = req.config?.projects?.maxInstructionsLength;
    const invalid =
      typeof instructions !== 'string'
        ? 'instructions must be a string'
        : instructionValidationError(instructions, maxLength);
    if (invalid) {
      return res.status(400).json({ error: invalid });
    }
    if (!Number.isInteger(contextRevision) || contextRevision < 0) {
      return res.status(400).json({ error: 'contextRevision must be a non-negative integer' });
    }

    try {
      const user = getUserId(req);
      const project = await deps.getChatProject(user, projectId);
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      const limits = { maxInstructionsLength: maxLength };
      const saved = project.access
        ? await deps.editSharedInstructions(
            user,
            projectId,
            { instructions, contextRevision },
            limits,
          )
        : await deps.updateChatProject(user, projectId, { instructions, contextRevision }, limits);
      if (!saved) {
        return res.status(403).json({ error: 'Only the owner changes these instructions' });
      }
      return res
        .status(200)
        .json(project.instructionsTeam ? { ...saved, instructionsTeam: true } : saved);
    } catch (error) {
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      logger.error('[projects] Error changing instructions', error);
      return res.status(500).json({ error: 'Error changing instructions' });
    }
  }

  /** The kept changes, newest first, for whoever may change the instructions. */
  async function instructionHistory(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const user = getUserId(req);
      const kept = await deps.getInstructionHistory(user, projectId);
      if (!kept) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      const { changes, teamHeld } = kept;
      const names = await deps.namesOf([...new Set(changes.map((change) => change.by))]);
      return res.status(200).json({
        teamHeld,
        history: changes.map((change) => ({
          at: change.at,
          by: names.get(change.by) ?? '',
          mine: change.by === user,
          text: change.text,
        })),
      });
    } catch (error) {
      logger.error('[projects] Error reading instruction history', error);
      return res.status(500).json({ error: 'Error reading instruction history' });
    }
  }

  /** The owner empties the versions of their project's instructions. */
  async function clearInstructionHistory(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const cleared = await deps.clearInstructionHistory(getUserId(req), projectId);
      return cleared ? res.status(204).end() : res.status(404).json({ error: PROJECT_NOT_FOUND });
    } catch (error) {
      logger.error('[projects] Error clearing instruction history', error);
      return res.status(500).json({ error: 'Error clearing instruction history' });
    }
  }

  async function createProject(req: ProjectRequest, res: Response): Promise<Response> {
    const parsed = createProjectInput(
      req,
      req.config?.projects?.maxInstructionsLength,
      req.config?.projects?.maxDescriptionLength,
    );
    if ('error' in parsed) {
      return res.status(400).json({ error: parsed.error });
    }

    try {
      const project = await deps.createChatProject(
        getUserId(req),
        /* TENANT-ONLY: a project made through this route is a person's own, and asks what it is about. */
        { ...parsed.input, firstBrief: true },
        req.config?.projects,
      );
      return res.status(201).json(project);
    } catch (error) {
      const refused = parentRefusal(res, error);
      if (refused) {
        return refused;
      }
      logger.error('[projects] Error creating project', error);
      return res.status(500).json({ error: 'Error creating project' });
    }
  }

  async function assignConversationToProject(
    req: ProjectRequest,
    res: Response,
  ): Promise<Response> {
    const { conversationId } = req.params;
    const projectId = req.body?.projectId ?? null;

    if (projectId !== null && typeof projectId !== 'string') {
      return res.status(400).json({ error: 'projectId must be a string or null' });
    }

    try {
      const result = await deps.assignConversationToProject(
        getUserId(req),
        conversationId,
        projectId,
      );
      if (!result) {
        return res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      }
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof Error && error.message === PROJECT_NOT_FOUND) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      logger.error('[projects] Error assigning conversation to project', error);
      return res.status(500).json({ error: 'Error assigning conversation to project' });
    }
  }

  /** Its page was opened by a member: the dot of the share goes. The owner's opening is not kept. */
  async function markProjectSeen(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const project = await deps.getChatProject(getUserId(req), projectId);
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      if (project.access) {
        await deps.markChatProjectSeen(getUserId(req), projectId, String(project.user));
      }
      return res.status(204).send();
    } catch (error) {
      logger.error('[projects] Error marking project opened', error);
      return res.status(500).json({ error: 'Error marking project opened' });
    }
  }

  async function getProject(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const project = await deps.getChatProject(getUserId(req), projectId);
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(project);
    } catch (error) {
      logger.error('[projects] Error getting project', error);
      return res.status(500).json({ error: 'Error getting project' });
    }
  }

  async function updateProject(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    const input: UpdateChatProjectInput = {};
    if (req.body?.name !== undefined) {
      const name = normalizeString(req.body.name);
      if (!name) {
        return res.status(400).json({ error: 'name is required' });
      }
      input.name = name;
    }
    if (req.body?.description !== undefined) {
      const description = typeof req.body.description === 'string' ? req.body.description : '';
      const maxDescriptionLength =
        req.config?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
      if (description.trim().length > maxDescriptionLength) {
        return res
          .status(400)
          .json({ error: `description must be at most ${maxDescriptionLength} characters` });
      }
      input.description = description;
    }
    if (req.body?.instructions !== undefined) {
      const error = instructionValidationError(
        req.body.instructions,
        req.config?.projects?.maxInstructionsLength,
      );
      if (error) {
        return res.status(400).json({ error });
      }
      input.instructions = req.body.instructions;
    }
    if (req.body?.contextRevision !== undefined) {
      const revision = req.body.contextRevision;
      if (!Number.isInteger(revision) || revision < 0) {
        return res.status(400).json({ error: 'contextRevision must be a non-negative integer' });
      }
      input.contextRevision = revision;
    }
    const parentProjectId = parseParent(req.body?.parentProjectId);
    if (parentProjectId === false) {
      return res.status(400).json({ error: INVALID_PARENT });
    }
    if (parentProjectId !== undefined) {
      input.parentProjectId = parentProjectId;
    }
    const voice = parseVoice(req.body?.voice);
    if (voice === false) {
      return res.status(400).json({ error: INVALID_VOICE });
    }
    if (voice !== undefined) {
      input.voice = voice;
    }
    const memoryTags: unknown = req.body?.memoryTags;
    if (memoryTags !== undefined) {
      if (!Array.isArray(memoryTags) || !memoryTags.every((tag) => typeof tag === 'string')) {
        return res.status(400).json({ error: 'memoryTags must be a list of tags' });
      }
      input.memoryTags = memoryTags;
    }
    const modelOverride: unknown = req.body?.modelOverride;
    if (modelOverride !== undefined) {
      if (modelOverride !== null && typeof modelOverride !== 'string') {
        return res.status(400).json({ error: 'modelOverride must be a string or null' });
      }
      if (typeof modelOverride === 'string' && modelOverride.trim() !== '') {
        const refusal = (await options.checkModelOverride?.(req, modelOverride.trim())) ?? null;
        if (refusal != null) {
          return res.status(403).json({ error: 'model_not_allowed', message: refusal });
        }
      }
      input.modelOverride = typeof modelOverride === 'string' ? modelOverride.trim() : null;
    }

    try {
      const project = await deps.updateChatProject(
        getUserId(req),
        projectId,
        input,
        req.config?.projects,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(project);
    } catch (error) {
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      const refused = parentRefusal(res, error);
      if (refused) {
        return refused;
      }
      logger.error('[projects] Error updating project', error);
      return res.status(500).json({ error: 'Error updating project' });
    }
  }
  async function listProjectFiles(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const project = await deps.getChatProject(getUserId(req), projectId);
      if (!project || !isSameChatProjectTenant(project.tenantId, req.user?.tenantId)) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      const files = await listChatProjectFileViews({
        project,
        userId: getUserId(req),
        tenantId: project.tenantId,
        getProjectFiles: deps.getProjectFiles,
      });
      return res.status(200).json(files);
    } catch (error) {
      logger.error('[projects] Error listing project files', error);
      return res.status(500).json({ error: 'Error listing project files' });
    }
  }

  async function listAvailableProjectFiles(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    const limit = parseAvailableProjectFilesLimit(req.query.limit);
    const cursor = queryString(req.query.cursor);
    if (limit == null || cursor === '') {
      return res.status(400).json({ error: 'Invalid project file pagination' });
    }

    try {
      parseAvailableProjectFilesCursor(cursor);
      const userId = getUserId(req);
      const project = await deps.getChatProject(userId, projectId);
      if (!project || !isSameChatProjectTenant(project.tenantId, req.user?.tenantId)) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      const result = await deps.getAvailableProjectFiles({
        userId,
        tenantId: project.tenantId ?? null,
        excludedFileIds: project.file_ids ?? [],
        limit,
        cursor: cursor ?? null,
        search: queryString(req.query.search),
      });
      return res.status(200).json({
        files: result.files.map(toRuntimeFile),
        nextCursor: result.nextCursor,
      });
    } catch (error) {
      if (error instanceof InvalidAvailableProjectFilesCursorError || error instanceof RangeError) {
        return res.status(400).json({ error: 'Invalid project file pagination' });
      }
      logger.error('[projects] Error listing available project files', error);
      return res.status(500).json({ error: 'Error listing available project files' });
    }
  }

  async function addProjectFile(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    const fileId = req.body?.file_id;
    if (typeof fileId !== 'string' || fileId.length === 0) {
      return res.status(400).json({ error: 'file_id must be a string' });
    }

    try {
      const project = await deps.addChatProjectFile(
        getUserId(req),
        projectId,
        fileId,
        req.config?.projects,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(project);
    } catch (error) {
      if (error instanceof Error && error.message === PROJECT_FILE_UNAVAILABLE) {
        return res.status(400).json({ error: PROJECT_FILE_UNAVAILABLE });
      }
      if (error instanceof Error && error.message === PROJECT_FILE_LIMIT_REACHED) {
        return res.status(409).json({ error: PROJECT_FILE_LIMIT_REACHED });
      }
      logger.error('[projects] Error adding project file', error);
      return res.status(500).json({ error: 'Error adding project file' });
    }
  }

  async function removeProjectFile(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId, fileId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    if (typeof fileId !== 'string' || fileId.length === 0) {
      return res.status(400).json({ error: 'fileId must be a string' });
    }

    try {
      const project = await deps.removeChatProjectFile(getUserId(req), projectId, fileId);
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(project);
    } catch (error) {
      logger.error('[projects] Error removing project file', error);
      return res.status(500).json({ error: 'Error removing project file' });
    }
  }

  async function deleteProject(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const result = await deps.deleteChatProject(getUserId(req), projectId);
      if (!result.deletedCount) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(result);
    } catch (error) {
      logger.error('[projects] Error deleting project', error);
      return res.status(500).json({ error: 'Error deleting project' });
    }
  }

  return {
    listProjects,
    createProject,
    assignConversationToProject,
    getProject,
    markProjectSeen,
    editInstructions,
    instructionHistory,
    clearInstructionHistory,
    updateProject,
    deleteProject,
    listProjectFiles,
    listAvailableProjectFiles,
    addProjectFile,
    removeProjectFile,
  };
}
