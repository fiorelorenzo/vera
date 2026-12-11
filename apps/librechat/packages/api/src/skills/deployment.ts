import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import crypto from 'crypto';
import { Types } from 'mongoose';
import { mergeCodeEnvRef, type CodeEnvRef, type CodeEnvRefMap } from 'librechat-data-provider';
import {
  logger,
  partitionIssues,
  validateSkillName,
  validateSkillBody,
  validateRelativePath,
  inferSkillFileCategory,
  validateSkillFrontmatter,
  validateSkillDescription,
  deriveStructuredFrontmatterFields,
  normalizeSkillFrontmatterKeys,
} from '@librechat/data-schemas';
import type { ValidationIssue } from '@librechat/data-schemas';
import { parseFrontmatter, guessMimeType } from './import';

export const DEPLOYMENT_SKILLS_DIR_ENV = 'DEPLOYMENT_SKILLS_DIR';
export const DEFAULT_DEPLOYMENT_SKILLS_DIR = 'skill';
/**
 * Directories (joined like `DEPLOYMENT_SKILLS_DIR`, and a subset of it) whose skills are the installation
 * owner's own procedures, the learned skills written from the owner's conversations. On a multi-user head
 * only the owner and administrators resolve them (`mergeDeploymentSkillIds` with `includeOwnerOnly`).
 */
export const DEPLOYMENT_SKILLS_OWNER_DIRS_ENV = 'DEPLOYMENT_SKILLS_OWNER_DIRS';
/**
 * Directories of `DEPLOYMENT_SKILLS_DIR` that may not exist yet (a subset of it): such a directory that is absent is skipped, where
 * any other listed directory that is absent is an error. The team's skills (`<learned>/team`) are one: a directory of a git working
 * copy that git removes when its last file goes, and that a fresh installation has not made yet.
 */
export const DEPLOYMENT_SKILLS_OPTIONAL_DIRS_ENV = 'DEPLOYMENT_SKILLS_OPTIONAL_DIRS';
/**
 * The directory that holds each person's library (`<dir>/<person key>/skills/<name>/SKILL.md`, LOR-920). It is NOT part of
 * `DEPLOYMENT_SKILLS_DIR`: a skill of it is loaded for its person only (`ids`, `mergeDeploymentSkillIds` with `personKey`),
 * and two people's skills of one name coexist. Absent means no libraries; a directory that does not exist yet is skipped.
 */
export const DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV = 'DEPLOYMENT_SKILLS_PEOPLE_DIR';
/** Same pattern as the skills service's person key (`packages/core/library-layout.mjs`). */
const PERSON_KEY_PATTERN = /^[a-z0-9-]{1,64}$/;

/** The verified session user's person key (lowercase id), or undefined when it is not a safe key. Never read from a request body. */
export function personKeyOfUser(
  user: { id?: unknown; _id?: unknown } | null | undefined,
): string | undefined {
  const key = String(user?.id ?? user?._id ?? '').toLowerCase();
  return PERSON_KEY_PATTERN.test(key) ? key : undefined;
}

/** The id the registry gives the skill `name` of the person `personKey`'s library (`loadPeopleSkills`): a function of the two, so it is known before the registry has loaded the skill. */
export function personSkillId(personKey: string, name: string): Types.ObjectId {
  return stableObjectId(`deployment-skill:person:${personKey}:${name}`);
}

/**
 * Whether `skill` is in another person's library than `user`'s (LOR-920): such a skill must answer not found to anyone but its
 * person, whatever the request or the role, because its id is a hash of a key and a name and so can be guessed.
 */
export function isOtherPersonsSkill(
  skill: { sourceMetadata?: { person?: string } } | null | undefined,
  user: { id?: unknown; _id?: unknown } | null | undefined,
): boolean {
  const person = skill?.sourceMetadata?.person;
  return person !== undefined && person !== personKeyOfUser(user);
}
export const DEPLOYMENT_SKILL_SOURCE = 'deployment';
export const DEPLOYMENT_SKILL_FILE_SOURCE = 'deployment';

const SKILL_MD = 'SKILL.md';
const MAX_CACHED_TEXT_BYTES = 512 * 1024;

let deploymentAuthorId: Types.ObjectId | undefined;

/** Constructed on demand so importing this module never depends on a live mongoose binding. */
function getDeploymentAuthorId(): Types.ObjectId {
  deploymentAuthorId ??= new Types.ObjectId('de9100000000000000000000');
  return deploymentAuthorId;
}

type SkillId = Types.ObjectId | string;

export type DeploymentSkillFile = {
  _id: Types.ObjectId;
  skillId: Types.ObjectId;
  relativePath: string;
  file_id: string;
  filename: string;
  filepath: string;
  source: typeof DEPLOYMENT_SKILL_FILE_SOURCE;
  mimeType: string;
  bytes: number;
  category: 'script' | 'reference' | 'asset' | 'other';
  isExecutable: boolean;
  author: Types.ObjectId;
  content?: string;
  isBinary?: boolean;
  codeEnvRef?: CodeEnvRef;
  codeEnvRefs?: CodeEnvRefMap;
  createdAt: Date;
  updatedAt: Date;
};

export type DeploymentSkill = {
  _id: Types.ObjectId;
  name: string;
  displayTitle?: string;
  description: string;
  body: string;
  frontmatter: Record<string, unknown>;
  category: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
  author: Types.ObjectId;
  authorName: string;
  version: number;
  source: typeof DEPLOYMENT_SKILL_SOURCE;
  sourceMetadata: {
    deployment: true;
    directory: string;
    plugin?: string;
    /** The skill comes from a directory of `DEPLOYMENT_SKILLS_OWNER_DIRS`: the owner's own procedures. */
    ownerOnly?: true;
    /** LOR-920: the person whose library the skill is in; only that person's runs resolve it. */
    person?: string;
    /** LOR-920: the voices (`metadata.voices`) a person's skill is for; an agent gets it when its voice is listed. */
    voices?: string[];
    /** LOR-920: `metadata.agents`, whether the person's coding agents get the skill too (the head ignores it). */
    agents?: boolean;
    /**
     * TENANT-ONLY (LOR-727): the last segment of the directory the skill was loaded from (`shared`, `head`, `team`, ...), so the
     * skills page can say where a skill comes from.
     */
    root?: string;
  };
  fileCount: number;
  alwaysApply: boolean;
  isPublic: true;
  deployment: true;
  files: DeploymentSkillFile[];
  createdAt: Date;
  updatedAt: Date;
};

type SkillLookupOptions = {
  preferUserInvocable?: boolean;
  preferModelInvocable?: boolean;
};

type SkillSummaryRow = {
  _id: Types.ObjectId;
  name: string;
  displayTitle?: string;
  description: string;
  category?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
  author: Types.ObjectId;
  authorName?: string;
  version?: number;
  source?: string;
  sourceMetadata?: Record<string, unknown>;
  fileCount?: number;
  alwaysApply?: boolean;
  isPublic?: boolean;
  tenantId?: string;
  deployment?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
};

type SkillDetailRow = SkillSummaryRow & {
  body: string;
  frontmatter?: Record<string, unknown>;
  version: number;
  fileCount: number;
};

type AlwaysApplySkillRow = {
  _id: Types.ObjectId;
  name: string;
  body: string;
  author: Types.ObjectId | string;
  allowedTools?: string[];
  deployment?: boolean;
  updatedAt?: Date;
};

type ListSkillsByAccessParams = {
  accessibleIds: Types.ObjectId[];
  category?: string;
  search?: string;
  limit: number;
  cursor?: string | null;
};

type ListSkillsByAccessResult = {
  skills: SkillSummaryRow[];
  has_more?: boolean;
  after?: string | null;
};

type ListAlwaysApplyParams = {
  accessibleIds: Types.ObjectId[];
  limit: number;
  cursor?: string | null;
};

type ListAlwaysApplyResult = {
  skills: AlwaysApplySkillRow[];
  has_more?: boolean;
  after?: string | null;
};

type SkillFileRow = Omit<
  DeploymentSkillFile,
  'codeEnvRef' | 'codeEnvRefs' | 'content' | 'isBinary'
> & {
  storageKey?: string;
  storageRegion?: string;
  tenantId?: string;
};

type SkillFileContentRow = SkillFileRow & {
  codeEnvRef?: CodeEnvRef;
  codeEnvRefs?: CodeEnvRefMap;
  content?: string;
  isBinary?: boolean;
};

export type DeploymentSkillBaseMethods = {
  getSkillById?: (id: SkillId) => Promise<SkillDetailRow | null>;
  getSkillByName?: (
    name: string,
    accessibleIds: Types.ObjectId[],
    options?: SkillLookupOptions,
  ) => Promise<SkillDetailRow | null>;
  listSkillsByAccess?: (params: ListSkillsByAccessParams) => Promise<ListSkillsByAccessResult>;
  listAlwaysApplySkills?: (params: ListAlwaysApplyParams) => Promise<ListAlwaysApplyResult>;
  listSkillFiles?: (skillId: SkillId) => Promise<SkillFileRow[]>;
  getSkillFileByPath?: (
    skillId: SkillId,
    relativePath: string,
  ) => Promise<SkillFileContentRow | null>;
  updateSkillFileContent?: (
    skillId: SkillId,
    relativePath: string,
    update: { content?: string; isBinary?: boolean },
    expectedFileId?: string,
  ) => Promise<void>;
  updateSkillFileCodeEnvIds?: (
    updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
  ) => Promise<{ matchedCount: number; modifiedCount: number } | void>;
};

type Cursor = { updatedAt: Date; _id: Types.ObjectId };
type CollisionFilterResult<T> = {
  rows: T[];
};

export type LoadDeploymentSkillsOptions = {
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Skills contributed by Agent Plugins packages, which yield to the deployment directory on a name conflict. */
  additionalSkills?: DeploymentSkill[];
};

type DirectoryResolution = {
  directory: string;
  explicitlyConfigured: boolean;
};

export type LoadedSkillDirectory = {
  directory: string;
  relativeDirectory: string;
};

export type SkillIdentity = {
  /** Namespace for the deterministic skill id; keeps same-named skills from different sources distinct. */
  idNamespace?: string;
  /** Agent Plugins package that contributed the skill, when it came from one. */
  plugin?: string;
  /** Namespace for the ids of the skill's files, where the skill name alone is not unique (two people's skills). */
  fileNamespace?: string;
};

export class DeploymentSkillRegistry {
  private readonly skillsById = new Map<string, DeploymentSkill>();
  private readonly skillsByName = new Map<string, DeploymentSkill[]>();
  private readonly filesByPath = new Map<string, DeploymentSkillFile>();

  constructor(
    private readonly directory: string | null,
    skills: DeploymentSkill[],
  ) {
    for (const skill of skills) {
      this.skillsById.set(skill._id.toString(), skill);
      const named = this.skillsByName.get(skill.name);
      if (named) {
        named.push(skill);
      } else {
        this.skillsByName.set(skill.name, [skill]);
      }
      for (const file of skill.files) {
        this.filesByPath.set(file.filepath, file);
      }
    }
  }

  getDirectory(): string | null {
    return this.directory;
  }

  list(): DeploymentSkill[] {
    return Array.from(this.skillsById.values());
  }

  /**
   * The ids a caller may use. A person's library skill (LOR-920) is included for `personKey` only: with no
   * `personKey` no library skill is, and another person's never is.
   */
  ids(options: { includeOwnerOnly?: boolean; personKey?: string } = {}): Types.ObjectId[] {
    const includeOwnerOnly = options.includeOwnerOnly !== false;
    return this.list()
      .filter((skill) => includeOwnerOnly || skill.sourceMetadata.ownerOnly !== true)
      .filter(
        (skill) =>
          skill.sourceMetadata.person === undefined ||
          skill.sourceMetadata.person === options.personKey,
      )
      .map((skill) => skill._id);
  }

  hasId(id: SkillId | undefined): boolean {
    return id != null && this.skillsById.has(id.toString());
  }

  getById(id: SkillId): DeploymentSkill | null {
    return this.skillsById.get(id.toString()) ?? null;
  }

  getByName(
    name: string,
    accessibleIds: Types.ObjectId[],
    _options?: SkillLookupOptions,
  ): DeploymentSkill | null {
    const named = this.skillsByName.get(name);
    if (!named) {
      return null;
    }
    return named.find((skill) => hasAccessibleId(accessibleIds, skill._id)) ?? null;
  }

  namesByAccess(accessibleIds: Types.ObjectId[]): Set<string> {
    const accessibleSet = new Set(accessibleIds.map((id) => id.toString()));
    const names = new Set<string>();
    for (const skill of this.list()) {
      if (accessibleSet.has(skill._id.toString())) {
        names.add(skill.name);
      }
    }
    return names;
  }

  listByAccess(params: ListSkillsByAccessParams): DeploymentSkill[] {
    const accessibleSet = new Set(params.accessibleIds.map((id) => id.toString()));
    const cursor = decodeCursor(params.cursor);
    const search = params.search?.toLowerCase();
    return this.list()
      .filter((skill) => accessibleSet.has(skill._id.toString()))
      .filter((skill) => !params.category || skill.category === params.category)
      .filter((skill) => {
        if (!search) {
          return true;
        }
        return (
          skill.name.toLowerCase().includes(search) ||
          skill.description.toLowerCase().includes(search) ||
          (skill.displayTitle?.toLowerCase().includes(search) ?? false)
        );
      })
      .filter((skill) => isAfterCursor(skill, cursor))
      .sort(compareBySkillCursor);
  }

  listAlwaysApply(params: ListAlwaysApplyParams): DeploymentSkill[] {
    const accessibleSet = new Set(params.accessibleIds.map((id) => id.toString()));
    const cursor = decodeCursor(params.cursor);
    return this.list()
      .filter((skill) => skill.alwaysApply === true)
      .filter((skill) => accessibleSet.has(skill._id.toString()))
      .filter((skill) => isAfterCursor(skill, cursor))
      .sort(compareBySkillCursor);
  }

  listFiles(skillId: SkillId): DeploymentSkillFile[] | null {
    const skill = this.getById(skillId);
    return skill ? [...skill.files] : null;
  }

  getFileByPath(skillId: SkillId, relativePath: string): DeploymentSkillFile | null {
    const skill = this.getById(skillId);
    if (!skill) {
      return null;
    }
    return skill.files.find((file) => file.relativePath === relativePath) ?? null;
  }

  hasFilePath(filepath: string): boolean {
    return this.filesByPath.has(filepath);
  }

  updateFileCodeEnvRefs(
    updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
  ): Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }> {
    const dbUpdates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }> = [];
    for (const update of updates) {
      const file = this.getFileByPath(update.skillId, update.relativePath);
      if (!file) {
        dbUpdates.push(update);
        continue;
      }
      Object.assign(file, mergeCodeEnvRef(file, update.codeEnvRef));
    }
    return dbUpdates;
  }
}

let registry = new DeploymentSkillRegistry(null, []);
const warnedDeploymentNameCollisions = new Set<string>();

export function getDeploymentSkillRegistry(): DeploymentSkillRegistry {
  return registry;
}

/**
 * Atomically replaces the process-wide registry. Every reader goes through the
 * module-level binding on each call, so the next call sees `next` in full and
 * a call already in flight keeps the instance it started with.
 */
export function setDeploymentSkillRegistry(next: DeploymentSkillRegistry): void {
  registry = next;
}

export function getDeploymentSkillIds(
  options: { includeOwnerOnly?: boolean; personKey?: string } = {},
): Types.ObjectId[] {
  return registry.ids(options);
}

/**
 * `ids` plus the deployment skills a caller may use. `includeOwnerOnly` is the caller's decision
 * (the signed-in person, never the request body): false leaves the owner's learned skills out, so
 * the skill list, the skill tool and an agent's allowlist cannot reach them.
 */
export function mergeDeploymentSkillIds(
  ids: Array<SkillId>,
  options: { includeOwnerOnly: boolean; personKey?: string },
): Types.ObjectId[] {
  const seen = new Set<string>();
  const merged: Types.ObjectId[] = [];
  for (const id of [...ids, ...registry.ids(options)]) {
    const oid = typeof id === 'string' ? new Types.ObjectId(id) : id;
    const key = oid.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(oid);
  }
  return merged;
}

export function isDeploymentSkillId(id: SkillId | undefined): boolean {
  return registry.hasId(id);
}

export function isDeploymentSkillFileSource(source: unknown): boolean {
  return source === DEPLOYMENT_SKILL_FILE_SOURCE;
}

export function getDeploymentSkillById(id: SkillId): DeploymentSkill | null {
  return registry.getById(id);
}

export async function getDeploymentSkillDownloadStream(
  filepath: string,
): Promise<NodeJS.ReadableStream> {
  if (!registry.hasFilePath(filepath)) {
    throw new Error('Deployment skill file is not registered');
  }
  /* The registry outlives the files it lists, and `fs.createReadStream` only reports a
   * missing path as a stream error once a consumer is reading. Opening first rejects here. */
  const handle = await fs.promises.open(filepath, 'r');
  return handle.createReadStream();
}

/**
 * `DEPLOYMENT_SKILLS_DIR` is one directory or several joined by the platform path delimiter (`:` on
 * Linux), read in the order given. A product ships its own skills in a directory of its own next to
 * the operator's, and the two must not be merged into one tree on disk (each has its own writer and
 * its own git history), so the loader takes the list.
 */
export function resolveDeploymentSkillDirectories(options: LoadDeploymentSkillsOptions = {}): {
  directories: string[];
  explicitlyConfigured: boolean;
  ownerDirectories: string[];
  optionalDirectories: string[];
  /** `DEPLOYMENT_SKILLS_PEOPLE_DIR`, absolute, or undefined when the head has no libraries (LOR-920). */
  peopleDirectory?: string;
} {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? process.cwd();
  const configured = env[DEPLOYMENT_SKILLS_DIR_ENV]?.trim();
  const entries = (configured ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const raw = entries.length > 0 ? entries : [DEFAULT_DEPLOYMENT_SKILLS_DIR];
  const directories = [
    ...new Set(
      raw.map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(projectRoot, entry))),
    ),
  ];
  const resolveList = (value: string | undefined) =>
    (value ?? '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(projectRoot, entry)));
  const [peopleDirectory] = resolveList(env[DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV]);
  return {
    directories,
    explicitlyConfigured: entries.length > 0,
    ownerDirectories: resolveList(env[DEPLOYMENT_SKILLS_OWNER_DIRS_ENV]),
    optionalDirectories: resolveList(env[DEPLOYMENT_SKILLS_OPTIONAL_DIRS_ENV]),
    ...(peopleDirectory !== undefined && { peopleDirectory }),
  };
}

/** The first directory of the list: what a caller that only knows one directory reads. */
export function resolveDeploymentSkillDirectory(
  options: LoadDeploymentSkillsOptions = {},
): DirectoryResolution {
  const { directories, explicitlyConfigured } = resolveDeploymentSkillDirectories(options);
  return { directory: directories[0], explicitlyConfigured };
}

export async function initializeDeploymentSkills(
  options: LoadDeploymentSkillsOptions = {},
): Promise<DeploymentSkillRegistry> {
  const resolved = resolveDeploymentSkillDirectories(options);
  registry = await loadDeploymentSkillsFromDirectories(resolved.directories, {
    projectRoot: options.projectRoot ?? process.cwd(),
    explicitlyConfigured: resolved.explicitlyConfigured,
    ownerDirectories: resolved.ownerDirectories,
    optionalDirectories: resolved.optionalDirectories,
    ...(resolved.peopleDirectory !== undefined && { peopleDirectory: resolved.peopleDirectory }),
    ...(options.additionalSkills !== undefined && { additionalSkills: options.additionalSkills }),
  });
  const count = registry.list().length;
  if (count > 0) {
    logger.info(
      `[deploymentSkills] Loaded ${count} deployment skill(s) from ${resolved.directories.join(', ')}`,
    );
  } else {
    logger.debug(
      `[deploymentSkills] No deployment skills loaded from ${resolved.directories.join(', ')}`,
    );
  }
  return registry;
}

/**
 * Plugin-contributed skills yield to the deployment directory on a name
 * conflict: the operator's own `skill/` tree is the more specific source, and a
 * conflict must not fail startup the way a duplicate inside that tree does.
 */
function appendPluginSkills(
  skills: DeploymentSkill[],
  additionalSkills: DeploymentSkill[],
): DeploymentSkill[] {
  const claimed = new Set(skills.map((skill) => skill.name));
  const accepted: DeploymentSkill[] = [];
  for (const skill of additionalSkills) {
    if (claimed.has(skill.name)) {
      logger.warn(
        `[deploymentSkills] Plugin skill "${skill.name}" conflicts with a deployment skill and was skipped`,
      );
      continue;
    }
    claimed.add(skill.name);
    accepted.push(skill);
  }
  return accepted;
}

export async function loadDeploymentSkillsFromDirectory(
  directory: string,
  options: {
    projectRoot?: string;
    explicitlyConfigured?: boolean;
    ownerDirectories?: string[];
    optionalDirectories?: string[];
    peopleDirectory?: string;
    additionalSkills?: DeploymentSkill[];
  } = {},
): Promise<DeploymentSkillRegistry> {
  return loadDeploymentSkillsFromDirectories([directory], options);
}

/**
 * Loads several directories in order into one registry. A duplicate name inside one directory is
 * still an error (a hand edit of one tree must not go unnoticed); a name an EARLIER directory
 * already has is skipped with a warning, because the directories have different owners and the
 * later one must not be able to freeze the whole catalog by reusing a name.
 */
export async function loadDeploymentSkillsFromDirectories(
  directories: string[],
  options: {
    projectRoot?: string;
    explicitlyConfigured?: boolean;
    ownerDirectories?: string[];
    optionalDirectories?: string[];
    peopleDirectory?: string;
    additionalSkills?: DeploymentSkill[];
  } = {},
): Promise<DeploymentSkillRegistry> {
  const additionalSkills = options.additionalSkills ?? [];
  const claimed = new Set<string>();
  const skills: DeploymentSkill[] = [];
  let found = false;
  for (const directory of directories) {
    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.stat(directory);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' &&
        (options.explicitlyConfigured !== true || options.optionalDirectories?.includes(directory))
      ) {
        continue;
      }
      throw new Error(`Deployment skills directory not found: ${directory}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Deployment skills path must be a directory: ${directory}`);
    }
    found = true;

    const skillDirectories = await findSkillDirectories(
      directory,
      options.projectRoot ?? directory,
    );
    const loaded = await Promise.all(
      skillDirectories.map((skillDirectory) => loadSkillFromDirectory(skillDirectory, directory)),
    );
    for (const skill of loaded) {
      skill.sourceMetadata.root = path.basename(directory);
    }
    if (options.ownerDirectories?.includes(directory)) {
      for (const skill of loaded) {
        skill.sourceMetadata.ownerOnly = true;
      }
    }
    validateUniqueNames(loaded);
    for (const skill of loaded) {
      if (claimed.has(skill.name)) {
        logger.warn(
          `[deploymentSkills] Skill "${skill.name}" in ${directory} is already provided by an earlier directory and was skipped`,
        );
        continue;
      }
      claimed.add(skill.name);
      skills.push(skill);
    }
  }
  const primary = directories[0] ?? null;
  const people =
    options.peopleDirectory !== undefined
      ? await loadPeopleSkills(
          options.peopleDirectory,
          new Set([...claimed, ...additionalSkills.map((skill) => skill.name)]),
          options.projectRoot,
        )
      : [];
  if (!found) {
    return new DeploymentSkillRegistry(primary, [...additionalSkills, ...people]);
  }
  const merged = [...skills, ...appendPluginSkills(skills, additionalSkills), ...people];
  return new DeploymentSkillRegistry(primary, merged.sort(compareBySkillCursor));
}

/**
 * Each person's library (LOR-920): `<peopleDirectory>/<person key>/skills/<name>/SKILL.md`. A skill is seeded
 * `deployment-skill:person:<key>:<name>` so two people's skills of one name coexist, and carries its person, voices and agents
 * in `sourceMetadata`. A name a product, team or learned directory already has (`claimed`) wins and the person's is skipped
 * with a warning naming the person: the shared one must never be shadowed. A malformed person skill is skipped with a warning
 * and never throws: one person's broken file must not freeze the shared catalog (a failed load keeps the previous registry).
 */
async function loadPeopleSkills(
  peopleDirectory: string,
  claimed: ReadonlySet<string>,
  projectRoot: string = peopleDirectory,
): Promise<DeploymentSkill[]> {
  let keys: string[];
  try {
    keys = (await fs.promises.readdir(peopleDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && PERSON_KEY_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    logger.warn(
      `[deploymentSkills] Could not read the people directory ${peopleDirectory}: ${String(error)}`,
    );
    return [];
  }
  const skills: DeploymentSkill[] = [];
  for (const key of keys) {
    const root = path.join(peopleDirectory, key, 'skills');
    let names: string[];
    try {
      names = (await fs.promises.readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
    } catch {
      continue;
    }
    for (const dirName of names) {
      const directory = path.join(root, dirName);
      if (!(await fileExists(path.join(directory, SKILL_MD)))) {
        continue;
      }
      try {
        const skill = await loadSkillFromDirectory(
          { directory, relativeDirectory: relativeToRoot(projectRoot, directory) },
          root,
          { idNamespace: `deployment-skill:person:${key}`, fileNamespace: `person:${key}` },
        );
        if (skill.name !== dirName) {
          throw new Error(
            `the directory is "${dirName}" but the frontmatter name is "${skill.name}"`,
          );
        }
        if (claimed.has(skill.name)) {
          logger.warn(
            `[deploymentSkills] Library skill "${skill.name}" of person ${key} has the name of a built-in, team or learned skill and was skipped for that person`,
          );
          continue;
        }
        const metadata = skill.frontmatter.metadata;
        const meta =
          metadata != null && typeof metadata === 'object'
            ? (metadata as Record<string, unknown>)
            : {};
        skill.sourceMetadata.root = 'people';
        skill.sourceMetadata.person = key;
        skill.sourceMetadata.voices = Array.isArray(meta.voices)
          ? meta.voices.filter((voice): voice is string => typeof voice === 'string')
          : [];
        skill.sourceMetadata.agents = meta.agents === true;
        skills.push(skill);
      } catch (error) {
        logger.warn(
          `[deploymentSkills] Library skill ${dirName} of person ${key} could not be loaded and was skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return skills;
}

export function createDeploymentSkillMethods<T extends DeploymentSkillBaseMethods>(
  base: T,
): T & Required<Pick<DeploymentSkillBaseMethods, 'getSkillById'>> {
  const methods = {
    ...base,
    getSkillById: async (id: SkillId): Promise<SkillDetailRow | null> => {
      const deployment = registry.getById(id);
      if (deployment) {
        return toSkillDetailRow(deployment);
      }
      return base.getSkillById ? base.getSkillById(id) : null;
    },
    getSkillByName: async (
      name: string,
      accessibleIds: Types.ObjectId[],
      options?: SkillLookupOptions,
    ): Promise<SkillDetailRow | null> => {
      const deployment = registry.getByName(name, accessibleIds, options);
      if (deployment) {
        return toSkillDetailRow(deployment);
      }
      const dbSkill = base.getSkillByName
        ? await base.getSkillByName(name, stripDeploymentIds(accessibleIds), options)
        : null;
      return dbSkill;
    },
    listSkillsByAccess: async (
      params: ListSkillsByAccessParams,
    ): Promise<ListSkillsByAccessResult> => {
      const dbResult = base.listSkillsByAccess
        ? await base.listSkillsByAccess({
            ...params,
            accessibleIds: stripDeploymentIds(params.accessibleIds),
          })
        : { skills: [], has_more: false, after: null };
      const deploymentNames = registry.namesByAccess(params.accessibleIds);
      const filteredDb = filterDeploymentNameCollisions(dbResult.skills, deploymentNames, 'list');
      const dbPageBoundary = getDbPageBoundary(dbResult);
      const deploymentRows = limitRowsToDbPageBoundary(
        registry.listByAccess(params).map(toSkillSummaryRow),
        dbPageBoundary,
      );
      return mergeSkillPage({
        dbResult: {
          ...dbResult,
          skills: filteredDb.rows,
        },
        dbPageBoundary,
        deploymentRows,
        limit: params.limit,
      });
    },
    listAlwaysApplySkills: async (
      params: ListAlwaysApplyParams,
    ): Promise<ListAlwaysApplyResult> => {
      const dbResult = base.listAlwaysApplySkills
        ? await base.listAlwaysApplySkills({
            ...params,
            accessibleIds: stripDeploymentIds(params.accessibleIds),
          })
        : { skills: [], has_more: false, after: null };
      const deploymentNames = registry.namesByAccess(params.accessibleIds);
      const filteredDb = filterDeploymentNameCollisions(
        dbResult.skills,
        deploymentNames,
        'always-apply',
      );
      const dbPageBoundary = getDbPageBoundary(dbResult);
      return mergeAlwaysApplyPage({
        dbResult: {
          ...dbResult,
          skills: filteredDb.rows,
        },
        dbPageBoundary,
        deploymentRows: limitRowsToDbPageBoundary(
          registry.listAlwaysApply(params).map(toAlwaysApplyRow),
          dbPageBoundary,
        ),
        limit: params.limit,
      });
    },
    listSkillFiles: async (skillId: SkillId): Promise<SkillFileRow[]> => {
      const deploymentFiles = registry.listFiles(skillId);
      if (deploymentFiles) {
        return deploymentFiles.map(toSkillFileRow);
      }
      return base.listSkillFiles ? base.listSkillFiles(skillId) : [];
    },
    getSkillFileByPath: async (
      skillId: SkillId,
      relativePath: string,
    ): Promise<SkillFileContentRow | null> => {
      const deploymentFile = registry.getFileByPath(skillId, relativePath);
      if (deploymentFile) {
        return toSkillFileContentRow(deploymentFile);
      }
      return base.getSkillFileByPath ? base.getSkillFileByPath(skillId, relativePath) : null;
    },
    updateSkillFileContent: async (
      skillId: SkillId,
      relativePath: string,
      update: { content?: string; isBinary?: boolean },
      expectedFileId?: string,
    ): Promise<void> => {
      const deploymentFile = registry.getFileByPath(skillId, relativePath);
      if (deploymentFile) {
        if (update.content !== undefined) {
          deploymentFile.content = update.content;
        }
        if (update.isBinary !== undefined) {
          deploymentFile.isBinary = update.isBinary;
        }
        return;
      }
      if (base.updateSkillFileContent) {
        await base.updateSkillFileContent(skillId, relativePath, update, expectedFileId);
      }
    },
    updateSkillFileCodeEnvIds: async (
      updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
    ): Promise<{ matchedCount: number; modifiedCount: number } | void> => {
      const dbUpdates = registry.updateFileCodeEnvRefs(updates);
      if (dbUpdates.length === 0) {
        return { matchedCount: updates.length, modifiedCount: updates.length };
      }
      return base.updateSkillFileCodeEnvIds
        ? base.updateSkillFileCodeEnvIds(dbUpdates)
        : { matchedCount: 0, modifiedCount: 0 };
    },
  };
  return methods as T & Required<Pick<DeploymentSkillBaseMethods, 'getSkillById'>>;
}

async function findSkillDirectories(
  directory: string,
  projectRoot: string,
): Promise<LoadedSkillDirectory[]> {
  const directories: LoadedSkillDirectory[] = [];
  if (await fileExists(path.join(directory, SKILL_MD))) {
    directories.push({
      directory,
      relativeDirectory: relativeToRoot(projectRoot, directory),
    });
  }

  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const childDirectories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
  const childSkillChecks = await Promise.all(
    childDirectories.map(async (child) =>
      (await fileExists(path.join(child, SKILL_MD)))
        ? {
            directory: child,
            relativeDirectory: relativeToRoot(projectRoot, child),
          }
        : null,
    ),
  );
  for (const child of childSkillChecks) {
    if (child) {
      directories.push(child);
    }
  }
  return directories;
}

/**
 * Loads one `SKILL.md` directory into a deployment skill. Shared by the
 * deployment skills directory and Agent Plugins packages, which differ only in
 * how the skill is identified and attributed.
 */
export async function loadSkillFromDirectory(
  skillDirectory: LoadedSkillDirectory,
  rootDirectory: string,
  identity: SkillIdentity = {},
): Promise<DeploymentSkill> {
  const skillMdPath = path.join(skillDirectory.directory, SKILL_MD);
  const [content, stat] = await Promise.all([
    fs.promises.readFile(skillMdPath, 'utf8'),
    fs.promises.stat(skillMdPath),
  ]);
  const parsed = parseFrontmatter(content);
  const structured = parseStructuredFrontmatter(content);
  if ('error' in structured) {
    throw new Error(`${skillDirectory.relativeDirectory}/${SKILL_MD}: ${structured.error}`);
  }
  const frontmatter = structured.frontmatter ?? {};
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description : parsed.description;
  const name = typeof frontmatter.name === 'string' ? frontmatter.name : parsed.name;
  const issues: ValidationIssue[] = [
    ...validateSkillName(name),
    ...validateSkillDescription(description),
    ...validateSkillBody(content),
    ...validateSkillFrontmatter(frontmatter),
  ];
  if (parsed.invalidBooleans.length > 0) {
    issues.push(
      ...parsed.invalidBooleans.map((key) => ({
        field: `frontmatter.${key}`,
        code: 'INVALID_TYPE',
        message: `"${key}" must be a boolean (true or false)`,
      })),
    );
  }
  const { errors, warnings } = partitionIssues(issues);
  if (errors.length > 0) {
    throw new Error(
      `${skillDirectory.relativeDirectory}/${SKILL_MD}: ${errors
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  if (warnings.length > 0) {
    logger.warn(
      `[deploymentSkills] ${skillDirectory.relativeDirectory}/${SKILL_MD}: ${warnings
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  const derived = deriveStructuredFrontmatterFields(frontmatter);
  const skillId = stableObjectId(`${identity.idNamespace ?? 'deployment-skill'}:${name}`);
  const files = await loadDeploymentSkillFiles({
    skillId,
    skillName: name,
    skillDirectory: skillDirectory.directory,
    rootDirectory,
    ...(identity.fileNamespace !== undefined && { fileNamespace: identity.fileNamespace }),
  });
  return {
    _id: skillId,
    name,
    description,
    body: content,
    frontmatter,
    category: '',
    author: getDeploymentAuthorId(),
    authorName: 'Deployment',
    version: 1,
    source: DEPLOYMENT_SKILL_SOURCE,
    sourceMetadata: {
      deployment: true,
      directory: skillDirectory.relativeDirectory,
      ...(identity.plugin !== undefined && { plugin: identity.plugin }),
    },
    fileCount: files.length,
    alwaysApply: parsed.alwaysApply ?? false,
    isPublic: true,
    deployment: true,
    files,
    createdAt: stat.birthtime,
    updatedAt: stat.mtime,
    ...derived,
  };
}

async function loadDeploymentSkillFiles({
  skillId,
  skillName,
  skillDirectory,
  rootDirectory,
  fileNamespace,
}: {
  skillId: Types.ObjectId;
  skillName: string;
  skillDirectory: string;
  rootDirectory: string;
  fileNamespace?: string;
}): Promise<DeploymentSkillFile[]> {
  const files = await collectSkillFiles(skillDirectory, skillDirectory);
  const fileSeedName = fileNamespace !== undefined ? `${fileNamespace}:${skillName}` : skillName;
  const rows = await Promise.all(
    files.map(async (filePath) => {
      const relativePath = normalizePath(path.relative(skillDirectory, filePath));
      const issues = validateRelativePath(relativePath);
      if (issues.length > 0) {
        throw new Error(
          `${relativeToRoot(rootDirectory, filePath)}: ${issues
            .map((issue) => `${issue.field}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      const stat = await fs.promises.stat(filePath);
      const mimeType = guessMimeType(relativePath);
      const cache = await readCachedFileContent(filePath, stat.size);
      return {
        _id: stableObjectId(`deployment-skill-file:${fileSeedName}:${relativePath}`),
        skillId,
        relativePath,
        file_id: stableObjectId(
          `deployment-skill-file-id:${fileSeedName}:${relativePath}`,
        ).toString(),
        filename: path.basename(relativePath),
        filepath: filePath,
        source: DEPLOYMENT_SKILL_FILE_SOURCE,
        mimeType,
        bytes: stat.size,
        category: inferSkillFileCategory(relativePath),
        isExecutable: false,
        author: getDeploymentAuthorId(),
        createdAt: stat.birthtime,
        updatedAt: stat.mtime,
        ...cache,
      } satisfies DeploymentSkillFile;
    }),
  );
  return rows.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function collectSkillFiles(root: string, directory: string): Promise<string[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const results = await Promise.all(
    entries.map(async (entry) => {
      const filePath = path.join(directory, entry.name);
      const relativePath = normalizePath(path.relative(root, filePath));
      if (relativePath === SKILL_MD) {
        return [];
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`${relativePath}: symlinks are not allowed in deployment skills`);
      }
      if (entry.isDirectory()) {
        return collectSkillFiles(root, filePath);
      }
      if (!entry.isFile()) {
        return [];
      }
      return [filePath];
    }),
  );
  return results.flat();
}

async function readCachedFileContent(
  filePath: string,
  bytes: number,
): Promise<Pick<DeploymentSkillFile, 'content' | 'isBinary'>> {
  const file = await fs.promises.open(filePath, 'r');
  try {
    const probe = Buffer.alloc(Math.min(bytes, 8192));
    if (probe.length > 0) {
      await file.read(probe, 0, probe.length, 0);
    }
    if (probe.includes(0)) {
      return { isBinary: true };
    }
  } finally {
    await file.close();
  }
  if (bytes > MAX_CACHED_TEXT_BYTES) {
    return { isBinary: false };
  }
  return {
    isBinary: false,
    content: await fs.promises.readFile(filePath, 'utf8'),
  };
}

function parseStructuredFrontmatter(
  content: string,
): { frontmatter?: Record<string, unknown>; error?: undefined } | { error: string } {
  const trimmed = content.trim();
  if (!trimmed.startsWith('---')) {
    return { frontmatter: {} };
  }
  const after = trimmed.slice(3);
  const closingIdx = after.indexOf('\n---');
  if (closingIdx === -1) {
    return { error: `Invalid ${SKILL_MD} frontmatter: missing closing "---".` };
  }
  try {
    const parsed = yaml.load(after.slice(0, closingIdx));
    if (parsed == null) {
      return { frontmatter: {} };
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${SKILL_MD} frontmatter must be a YAML mapping.` };
    }
    const normalized = normalizeSkillFrontmatterKeys(parsed as Record<string, unknown>);
    if ('error' in normalized) {
      return { error: `Invalid ${SKILL_MD} frontmatter: ${normalized.error}` };
    }
    return { frontmatter: normalized.frontmatter };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Invalid ${SKILL_MD} frontmatter: ${message}` };
  }
}

function validateUniqueNames(skills: DeploymentSkill[]): void {
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) {
      throw new Error(`Duplicate deployment skill name "${skill.name}"`);
    }
    seen.add(skill.name);
  }
}

function mergeSkillPage({
  dbResult,
  dbPageBoundary,
  deploymentRows,
  limit,
}: {
  dbResult: ListSkillsByAccessResult;
  dbPageBoundary?: Cursor | null;
  deploymentRows: SkillSummaryRow[];
  limit: number;
}): ListSkillsByAccessResult {
  const boundedLimit = Math.min(Math.max(1, limit || 20), 100);
  const merged = [...deploymentRows, ...dbResult.skills].sort(compareBySkillCursor);
  const sliced = merged.slice(0, boundedLimit);
  const hasMore = merged.length > boundedLimit || dbResult.has_more === true;
  const cursorRow = getMergedPageCursor(sliced, boundedLimit, dbPageBoundary);
  return {
    skills: sliced,
    has_more: hasMore,
    after: hasMore && cursorRow ? encodeCursor(cursorRow) : null,
  };
}

function mergeAlwaysApplyPage({
  dbResult,
  dbPageBoundary,
  deploymentRows,
  limit,
}: {
  dbResult: ListAlwaysApplyResult;
  dbPageBoundary?: Cursor | null;
  deploymentRows: AlwaysApplySkillRow[];
  limit: number;
}): ListAlwaysApplyResult {
  const boundedLimit = Math.min(Math.max(1, limit || 20), 100);
  const merged = [...deploymentRows, ...dbResult.skills].sort(compareBySkillCursor);
  const sliced = merged.slice(0, boundedLimit);
  const hasMore = merged.length > boundedLimit || dbResult.has_more === true;
  const cursorRow = getMergedPageCursor(sliced, boundedLimit, dbPageBoundary);
  return {
    skills: sliced,
    has_more: hasMore,
    after: hasMore && cursorRow ? encodeCursor(cursorRow) : null,
  };
}

function getMergedPageCursor<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(
  sliced: T[],
  boundedLimit: number,
  dbPageBoundary?: Cursor | null,
): Pick<SkillSummaryRow, '_id' | 'updatedAt'> | null {
  const lastReturned = sliced.length > 0 ? sliced[sliced.length - 1] : null;
  if (sliced.length < boundedLimit && dbPageBoundary) {
    return dbPageBoundary;
  }
  return lastReturned;
}

function getDbPageBoundary<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(dbResult: {
  skills: T[];
  has_more?: boolean;
  after?: string | null;
}): Cursor | null {
  if (dbResult.has_more !== true) {
    return null;
  }
  const last = dbResult.skills.length > 0 ? dbResult.skills[dbResult.skills.length - 1] : null;
  if (last?.updatedAt) {
    return { _id: last._id, updatedAt: last.updatedAt };
  }
  return decodeCursor(dbResult.after);
}

function limitRowsToDbPageBoundary<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(
  rows: T[],
  dbPageBoundary: Cursor | null,
): T[] {
  if (!dbPageBoundary) {
    return rows;
  }
  return rows.filter((row) => compareBySkillCursor(row, dbPageBoundary) <= 0);
}

function toSkillSummaryRow(skill: DeploymentSkill): SkillSummaryRow {
  const { body: _body, frontmatter: _frontmatter, files: _files, ...row } = skill;
  return row;
}

function toSkillDetailRow(skill: DeploymentSkill): SkillDetailRow {
  const { files: _files, ...row } = skill;
  return row;
}

function toAlwaysApplyRow(skill: DeploymentSkill): AlwaysApplySkillRow {
  return {
    _id: skill._id,
    name: skill.name,
    body: skill.body,
    author: skill.author,
    deployment: true,
    updatedAt: skill.updatedAt,
    ...(skill.allowedTools !== undefined ? { allowedTools: skill.allowedTools } : {}),
  };
}

function toSkillFileRow(file: DeploymentSkillFile): SkillFileRow {
  const {
    codeEnvRef: _codeEnvRef,
    codeEnvRefs: _codeEnvRefs,
    content: _content,
    isBinary: _isBinary,
    ...row
  } = file;
  return row;
}

function toSkillFileContentRow(file: DeploymentSkillFile): SkillFileContentRow {
  return {
    ...toSkillFileRow(file),
    codeEnvRef: file.codeEnvRef,
    codeEnvRefs: file.codeEnvRefs,
    content: file.content,
    isBinary: file.isBinary,
  };
}

function stripDeploymentIds(ids: Types.ObjectId[]): Types.ObjectId[] {
  return ids.filter((id) => !registry.hasId(id));
}

function hasAccessibleId(ids: Types.ObjectId[], skillId: Types.ObjectId): boolean {
  const key = skillId.toString();
  return ids.some((id) => id.toString() === key);
}

function filterDeploymentNameCollisions<
  T extends { name: string } & Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
>(rows: T[], deploymentNames: Set<string>, context: string): CollisionFilterResult<T> {
  if (rows.length === 0 || deploymentNames.size === 0) {
    return { rows };
  }
  const hiddenNames = new Set<string>();
  const filtered = rows.filter((row) => {
    if (!deploymentNames.has(row.name)) {
      return true;
    }
    hiddenNames.add(row.name);
    return false;
  });
  if (hiddenNames.size > 0) {
    const unwarnedNames = Array.from(hiddenNames).filter((name) => {
      const key = `${context}:${name}`;
      if (warnedDeploymentNameCollisions.has(key)) {
        return false;
      }
      warnedDeploymentNameCollisions.add(key);
      return true;
    });
    if (unwarnedNames.length > 0) {
      logger.warn(
        `[deploymentSkills] Hid persisted ${context} skill row(s) shadowed by deployment skill name(s): ${unwarnedNames.join(', ')}`,
      );
    }
  }
  return { rows: filtered };
}

function compareBySkillCursor(
  a: Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
  b: Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
): number {
  const aTime = (a.updatedAt ?? new Date(0)).getTime();
  const bTime = (b.updatedAt ?? new Date(0)).getTime();
  if (aTime !== bTime) {
    return bTime - aTime;
  }
  return a._id.toString().localeCompare(b._id.toString());
}

function isAfterCursor(row: Pick<SkillSummaryRow, '_id' | 'updatedAt'>, cursor: Cursor | null) {
  if (!cursor) {
    return true;
  }
  const rowTime = (row.updatedAt ?? new Date(0)).getTime();
  const cursorTime = cursor.updatedAt.getTime();
  if (rowTime < cursorTime) {
    return true;
  }
  if (rowTime > cursorTime) {
    return false;
  }
  return row._id.toString() > cursor._id.toString();
}

function decodeCursor(cursor: string | null | undefined): Cursor | null {
  if (!cursor || cursor === 'undefined' || cursor === 'null') {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as {
      updatedAt?: string;
      _id?: string;
    };
    if (!decoded.updatedAt || !decoded._id || !Types.ObjectId.isValid(decoded._id)) {
      return null;
    }
    const updatedAt = new Date(decoded.updatedAt);
    if (Number.isNaN(updatedAt.getTime())) {
      return null;
    }
    return { updatedAt, _id: new Types.ObjectId(decoded._id) };
  } catch {
    return null;
  }
}

function encodeCursor(row: Pick<SkillSummaryRow, '_id' | 'updatedAt'>): string {
  return Buffer.from(
    JSON.stringify({
      updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
      _id: row._id.toString(),
    }),
  ).toString('base64');
}

function stableObjectId(seed: string): Types.ObjectId {
  return new Types.ObjectId(crypto.createHash('sha1').update(seed).digest('hex').slice(0, 24));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/');
}

function relativeToRoot(root: string, target: string): string {
  const relative = normalizePath(path.relative(root, target));
  return relative.length > 0 ? relative : '.';
}
