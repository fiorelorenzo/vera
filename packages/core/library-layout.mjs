// Where a person's library lives inside the skills service's git working copy (LOR-919). One module names every path, so
// the skills service, the head and the machine client agree on them, and a key or an id that came from a request never
// becomes a path without passing the checks here first.
//
//   people/<person key>/skills/<name>/SKILL.md         the person's skills (+ references/)
//   people/<person key>/rules/{profile,rules,writing}.md  their always-on rules
//   people/<person key>/machines/<machine id>/notes.md    facts true of one of their machines
//   people/<person key>/proposals/<id>.json              changes to the always-on text an agent proposed
//   people/<person key>/sources/<id>.json                an external source of vendored skills (LOR-921)
//
// The person key is the head's user id as `userKeyOf` (memory-bank.mjs) restricts it.

export const PEOPLE_DIRNAME = "people";
export const RULE_FILES = Object.freeze(["profile.md", "rules.md", "writing.md"]);

const PERSON_KEY = /^[a-z0-9-]{1,64}$/;
const MACHINE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SOURCE_ID = MACHINE_ID;

export const isPersonKey = (key) => typeof key === "string" && PERSON_KEY.test(key);
export const isMachineId = (id) => typeof id === "string" && MACHINE_ID.test(id);
export const isSourceId = (id) => typeof id === "string" && SOURCE_ID.test(id);

function person(key) {
  if (!isPersonKey(key)) throw new Error("not a person key");
  return `${PEOPLE_DIRNAME}/${key}`;
}

/** `people/<key>`: the root of one person's library. */
export const libraryRel = (key) => person(key);

/** `people/<key>/skills`: the directory of the person's skills, one `<name>/SKILL.md` each. */
export const librarySkillsRel = (key) => `${person(key)}/skills`;

/** `people/<key>/rules/<file>`, for one of `RULE_FILES`. */
export function rulesRel(key, file) {
  if (!RULE_FILES.includes(file)) throw new Error("not a rule file");
  return `${person(key)}/rules/${file}`;
}

/** `people/<key>/machines/<id>/notes.md`. */
export function machineNotesRel(key, machineId) {
  if (!isMachineId(machineId)) throw new Error("not a machine id");
  return `${person(key)}/machines/${machineId}/notes.md`;
}

/** `people/<key>/proposals`: one `<id>.json` per proposal. */
export const proposalsRel = (key) => `${person(key)}/proposals`;

/** `people/<key>/sources`: one `<id>.json` per external source of vendored skills. */
export const sourcesRel = (key) => `${person(key)}/sources`;

/** `people/<key>/sources/<id>.json`. */
export function sourceRel(key, id) {
  if (!isSourceId(id)) throw new Error("not a source id");
  return `${person(key)}/sources/${id}.json`;
}

// The files of a skill's folder (LOR-925). A path is at most `depth` segments of `[A-Za-z0-9._-]` (the character set the head's own `isSafeSkillFilePath` accepts, so
// a published skill's `README.md`, `LICENSE` and `Hero.tsx` are carried as they are), none starting with a dot, so it is also a path the head's loader accepts and one that
// can never leave the skill's directory. Two paths of one skill that differ only by case are refused by the lint (`lintFolder`): they would be one file on a case-insensitive
// filesystem. The skills service checks a path when a skill is written, and what stages a skill for a run checks it again before it writes a file.
const FILE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,59}$/;
export const MAX_SKILL_FILE_PATH = 200;

/** Why `path` cannot be a file of a skill's folder (besides its SKILL.md), or null. */
export function skillFilePathProblem(path, depth = 4) {
  if (typeof path !== "string" || path === "") return "a file path is required";
  const shown = JSON.stringify(path.slice(0, 80));
  if (path.length > MAX_SKILL_FILE_PATH) return `file path ${shown} is longer than ${MAX_SKILL_FILE_PATH} characters`;
  const segments = path.split("/");
  if (segments.length > depth) return `file path ${shown} is ${segments.length} folders deep, at most ${depth}`;
  if (path === "SKILL.md") return "SKILL.md is the skill itself: write it as the description and the body, not as a file";
  if (segments.some((s) => s.startsWith("."))) return `file path ${shown} has a dotfile or a "." / ".." segment: dotfiles are not carried`;
  if (!segments.every((s) => FILE_SEGMENT.test(s))) return `file path ${shown} must be letters, digits, "." "_" and "-" in each folder and file name`;
  return null;
}
