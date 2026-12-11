import fs from 'fs';
import path from 'path';
import { logger } from '@librechat/data-schemas';
import { personKeyOfUser } from '~/skills/deployment';

/**
 * TENANT-ONLY (LOR-920). Never goes upstream: see docs/fork.md.
 *
 * Each person's always-on rules. The renderer (`packages/core/render-prompt.mjs`) wraps BLOCK 1's body (the rules) and BLOCK 2's body
 * (who the assistant works for) in marker lines; before the instructions of a run are resolved, the signed-in person's own files of
 * the library (`<people dir>/<person key>/rules/{rules,writing,profile}.md`, `DEPLOYMENT_SKILLS_PEOPLE_DIR`) replace those bodies when
 * they exist and are not empty, and the markers are removed either way. A person with no files, or a head with no people
 * directory, reads the rendered text exactly as it was before the markers existed.
 */
export const PEOPLE_DIR_ENV = 'DEPLOYMENT_SKILLS_PEOPLE_DIR';

const MARKER = /^<!-- \/?assistant:(?:rules|profile) -->\n/gm;
const block = (name: 'rules' | 'profile') =>
  new RegExp(`^<!-- assistant:${name} -->\\n[\\s\\S]*?^<!-- /assistant:${name} -->\\n`, 'm');

type Cached = { mtimeMs: number; size: number; text: string };
const cache = new Map<string, Cached>();

/** The file's trimmed text, or '' when it is absent, unreadable or blank. Re-read only when its mtime or size moved. */
async function readLibraryFile(file: string): Promise<string> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch (error) {
    cache.delete(file);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`[personRules] Could not read ${file}: ${String(error)}`);
    }
    return '';
  }
  if (!stat.isFile()) {
    return '';
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.text;
  }
  try {
    const text = (await fs.promises.readFile(file, 'utf8')).trim();
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    return text;
  } catch (error) {
    logger.warn(`[personRules] Could not read ${file}: ${String(error)}`);
    return '';
  }
}

/** Joins non-empty parts with a blank line; '' when there is none. */
const joinParts = (...parts: string[]) => parts.filter((part) => part !== '').join('\n\n');

/**
 * `instructions` with BLOCK 1 and BLOCK 2 filled from `user`'s library where it has the files, and the markers removed. An
 * instruction text without markers (a hand-written agent) is returned untouched.
 */
export async function fillPersonRules(
  instructions: string,
  user: { id?: unknown; _id?: unknown } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (!instructions.includes('<!-- assistant:')) {
    return instructions;
  }
  let filled = instructions;
  const peopleDir = env[PEOPLE_DIR_ENV]?.trim();
  const key = personKeyOfUser(user);
  if (peopleDir && key) {
    const rulesDir = path.join(peopleDir, key, 'rules');
    const [rules, writing, profile] = await Promise.all([
      readLibraryFile(path.join(rulesDir, 'rules.md')),
      readLibraryFile(path.join(rulesDir, 'writing.md')),
      readLibraryFile(path.join(rulesDir, 'profile.md')),
    ]);
    const replace = (name: 'rules' | 'profile', text: string) => {
      if (text !== '') {
        filled = filled.replace(
          block(name),
          () => `<!-- assistant:${name} -->\n${text}\n<!-- /assistant:${name} -->\n`,
        );
      }
    };
    replace('rules', joinParts(rules, writing));
    replace('profile', profile);
  }
  return filled.replace(MARKER, '').replace(/\n{3,}/g, '\n\n');
}
