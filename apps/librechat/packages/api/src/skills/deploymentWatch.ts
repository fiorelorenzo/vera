import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { logger } from '@librechat/data-schemas';
import type { DeploymentSkill, LoadDeploymentSkillsOptions } from './deployment';
import {
  getDeploymentSkillRegistry,
  loadDeploymentSkillsFromDirectories,
  resolveDeploymentSkillDirectories,
  setDeploymentSkillRegistry,
} from './deployment';

export const DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV = 'DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS';
export const MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS = 1000;

const SKILL_MD = 'SKILL.md';

export type DeploymentSkillsCheckResult = 'unchanged' | 'reloaded' | 'failed';

export type DeploymentSkillsWatcher = {
  /** Polls the directory once; a reload happens only when its signature changed. */
  checkNow: () => Promise<DeploymentSkillsCheckResult>;
  stop: () => void;
};

/**
 * `DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS`: unset, empty or `0` is off. Anything else must be a
 * positive integer, raised to the floor so a typo cannot turn the poll into a busy loop.
 */
export function resolveDeploymentSkillsWatchInterval(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env[DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV]?.trim();
  if (!raw) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    logger.warn(
      `[deploymentSkills] Ignoring ${DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV}="${raw}": expected a positive integer number of milliseconds`,
    );
    return null;
  }
  if (parsed === 0) {
    return null;
  }
  if (parsed < MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS) {
    logger.warn(
      `[deploymentSkills] ${DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV}=${parsed} is below the ${MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS}ms floor; using the floor`,
    );
    return MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS;
  }
  return parsed;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function readEntries(directory: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function collectFileStats(root: string, directory: string, out: string[]): Promise<void> {
  const entries = await readEntries(directory);
  await Promise.all(
    entries.map(async (entry) => {
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return collectFileStats(root, filePath, out);
      }
      try {
        const stat = await fs.promises.lstat(filePath);
        const relative = path.relative(root, filePath).split(path.sep).join('/');
        out.push(`${relative}\0${stat.size}\0${stat.mtimeMs}`);
      } catch (error) {
        /* Deleted between readdir and lstat: the next poll sees the settled tree. */
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }),
  );
}

/**
 * Cheap change signature of what the loader reads: the same skill directories it discovers
 * (the root itself when it holds a `SKILL.md`, plus each direct child that does), and every
 * file beneath them. Anything else in the tree is ignored by the loader and by this hash.
 */
export async function computeDeploymentSkillsSignature(directory: string): Promise<string> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.stat(directory);
  } catch (error) {
    return `unreadable:${(error as NodeJS.ErrnoException).code ?? 'unknown'}`;
  }
  if (!rootStat.isDirectory()) {
    return 'not-a-directory';
  }
  const stats: string[] = [];
  if (await isFile(path.join(directory, SKILL_MD))) {
    await collectFileStats(directory, directory, stats);
  } else {
    const children = (await readEntries(directory)).filter((entry) => entry.isDirectory());
    const skillChildren = await Promise.all(
      children.map(async (child) => {
        const childPath = path.join(directory, child.name);
        return (await isFile(path.join(childPath, SKILL_MD))) ? childPath : null;
      }),
    );
    for (const childPath of skillChildren) {
      if (childPath) {
        await collectFileStats(directory, childPath, stats);
      }
    }
  }
  return crypto.createHash('sha1').update(stats.sort().join('\n')).digest('hex');
}

/**
 * The change signature of the people directory (LOR-920): each person's `skills/` directory, signed like any skills directory,
 * keyed by the person, so a person's edit reloads the catalog and a directory that is not a person key is ignored as the loader does.
 */
export async function computePeopleSkillsSignature(peopleDirectory: string): Promise<string> {
  let entries: fs.Dirent[];
  try {
    entries = await readEntries(peopleDirectory);
  } catch (error) {
    return `unreadable:${(error as NodeJS.ErrnoException).code ?? 'unknown'}`;
  }
  const keys = entries
    .filter((entry) => entry.isDirectory() && /^[a-z0-9-]{1,64}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const parts = await Promise.all(
    keys.map(
      async (key) =>
        `${key}:${await computeDeploymentSkillsSignature(path.join(peopleDirectory, key, 'skills'))}`,
    ),
  );
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}

/**
 * Deployment skills are versioned 1 forever, but the code-execution sandbox caches primed skill
 * files under `skill:<id>:v:<version>`, and in-flight prime dedupe is keyed the same way. A
 * skill whose id is stable but whose content changed therefore needs a different version, or the
 * sandbox would keep serving the previous upload. The version is a pure function of the content
 * (never below 2), so it is also stable across restarts and across a revert.
 */
function contentVersion(skill: DeploymentSkill): number {
  const hash = crypto.createHash('sha1');
  hash.update(`${skill.name}\0${skill.body}`);
  for (const file of skill.files) {
    hash.update(`\0${file.relativePath}\0${file.bytes}\0`);
    hash.update(file.content ?? String(file.updatedAt.getTime()));
  }
  return Math.max(2, hash.digest().readUInt32BE(0) & 0x7fffffff);
}

function stampContentVersions(skills: DeploymentSkill[]): void {
  for (const skill of skills) {
    skill.version = contentVersion(skill);
  }
}

/**
 * A skill whose content is unchanged keeps the sandbox refs already persisted on its files, so a
 * reload triggered by a neighbouring skill does not force every skill to be re-uploaded.
 */
function carryOverCodeEnvRefs(previous: DeploymentSkill[], next: DeploymentSkill[]): void {
  const previousById = new Map(previous.map((skill) => [skill._id.toString(), skill]));
  for (const skill of next) {
    const before = previousById.get(skill._id.toString());
    if (!before || before === skill || before.version !== skill.version) {
      continue;
    }
    const filesByPath = new Map(before.files.map((file) => [file.relativePath, file]));
    for (const file of skill.files) {
      const prior = filesByPath.get(file.relativePath);
      if (!prior || prior === file) {
        continue;
      }
      if (prior.codeEnvRef) {
        file.codeEnvRef = prior.codeEnvRef;
      }
      if (prior.codeEnvRefs) {
        file.codeEnvRefs = prior.codeEnvRefs;
      }
    }
  }
}

let activeWatcher: DeploymentSkillsWatcher | null = null;

/**
 * TENANT-ONLY (LOR-920). Runs the running watcher's check at once instead of at its next tick, so a write the head has just made
 * (a person's library skill, through the skills service) is in the registry when the answer goes out. `'not_watching'` when no
 * watch is running: nothing reloads by itself then, and the caller must not wait for it.
 */
export function checkDeploymentSkillsNow(): Promise<DeploymentSkillsCheckResult | 'not_watching'> {
  return activeWatcher ? activeWatcher.checkNow() : Promise.resolve('not_watching');
}

/**
 * Opt-in hot reload of the deployment skills directory. Returns `null` and starts nothing unless
 * `DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS` is a positive integer. Takes the same options as
 * `initializeDeploymentSkills`, and must run after it.
 *
 * Each poll hashes the directory; only when the hash moves is the loader re-run and the registry
 * swapped. A failed load (duplicate names, bad frontmatter, a half-written file) keeps the
 * previous registry and is not retried until the directory changes again.
 */
export function startDeploymentSkillsWatch(
  options: LoadDeploymentSkillsOptions = {},
): DeploymentSkillsWatcher | null {
  const intervalMs = resolveDeploymentSkillsWatchInterval(options.env ?? process.env);
  if (intervalMs == null) {
    return null;
  }
  activeWatcher?.stop();

  const resolved = resolveDeploymentSkillDirectories(options);
  const directoriesLabel = [
    ...resolved.directories,
    ...(resolved.peopleDirectory ? [resolved.peopleDirectory] : []),
  ].join(', ');
  const loadOptions = {
    projectRoot: options.projectRoot ?? process.cwd(),
    explicitlyConfigured: resolved.explicitlyConfigured,
    ownerDirectories: resolved.ownerDirectories,
    optionalDirectories: resolved.optionalDirectories,
    ...(resolved.peopleDirectory !== undefined && { peopleDirectory: resolved.peopleDirectory }),
    ...(options.additionalSkills !== undefined && { additionalSkills: options.additionalSkills }),
  };
  /** Unset until the first poll, which therefore always reloads once: an edit landing between
   *  the startup load and this call is picked up instead of silently baked into the baseline. */
  let lastSignature: string | undefined;
  let lastSignatureError: string | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  stampContentVersions(getDeploymentSkillRegistry().list());

  const check = async (): Promise<DeploymentSkillsCheckResult> => {
    let signature: string;
    try {
      const signatures = await Promise.all(
        resolved.directories.map(computeDeploymentSkillsSignature),
      );
      if (resolved.peopleDirectory !== undefined) {
        signatures.push(await computePeopleSkillsSignature(resolved.peopleDirectory));
      }
      signature =
        signatures.length === 1
          ? signatures[0]
          : crypto.createHash('sha1').update(signatures.join('\n')).digest('hex');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastSignatureError) {
        lastSignatureError = message;
        logger.warn(`[deploymentSkills] Could not scan ${directoriesLabel}: ${message}`);
      }
      return 'failed';
    }
    lastSignatureError = undefined;
    if (signature === lastSignature) {
      return 'unchanged';
    }
    /** Recorded before the load so a broken tree is not retried until it changes again. */
    lastSignature = signature;
    const previous = getDeploymentSkillRegistry();
    try {
      const next = await loadDeploymentSkillsFromDirectories(resolved.directories, loadOptions);
      const skills = next.list();
      stampContentVersions(skills);
      carryOverCodeEnvRefs(previous.list(), skills);
      setDeploymentSkillRegistry(next);
      logger.info(
        `[deploymentSkills] Hot-reloaded ${skills.length} deployment skill(s) from ${directoriesLabel}`,
      );
      return 'reloaded';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[deploymentSkills] Hot reload failed, keeping the previous ${previous.list().length} skill(s): ${message}`,
      );
      return 'failed';
    }
  };

  const checkNow = (): Promise<DeploymentSkillsCheckResult> => {
    const run = queue.then(check);
    queue = run.catch(() => undefined);
    return run;
  };

  const schedule = (): void => {
    timer = setTimeout(() => {
      void checkNow().finally(() => {
        if (!stopped) {
          schedule();
        }
      });
    }, intervalMs);
    timer.unref();
  };

  const watcher: DeploymentSkillsWatcher = {
    checkNow,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      if (activeWatcher === watcher) {
        activeWatcher = null;
      }
    },
  };
  activeWatcher = watcher;
  logger.info(`[deploymentSkills] Watching ${directoriesLabel} for changes every ${intervalMs}ms`);
  schedule();
  return watcher;
}
