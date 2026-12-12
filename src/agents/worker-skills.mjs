// The product's skills for a dispatched worker (LOR-630): the `shared` and `worker` trees of
// `<assistant checkout>/skills` (`src/tenant/skill-trees.mjs`), put in front of omp the way it reads skills
// natively, without writing anything into the run's worktree (a file there would show up in `git status` and
// could be committed into somebody's repo).
//
// `omp --mode rpc --config <overlay>`: the overlay is a settings file whose `skills.customDirectories` lists the two trees. omp scans each custom
// directory one level deep (`<dir>/<name>/SKILL.md`, the product layout) and a custom-directory skill outranks a same-named one from the box's own
// skill directories, so editing a shared skill once changes what the next run reads. The overlay is a settings layer above the global and the
// repository's: an array replaces the one below it, so `skills.customDirectories` set in the box's or the repo's own omp config does not apply to a
// dispatched omp run (those directories are not merged in). Everything else of the layers below (providers, the box's own skill directories) is unaffected.
//
// LOR-925: besides the product's trees, a run is given what its person's coding agents get of their library (the skills given to them with no machine restriction, or restricted
// to the installation's own box when the tenant names it, `library` below, as the skills service answers for that person alone) and the person's always-on rules (profile,
// rules, writing). The skills are staged into a directory of this run, read-only, and reach omp the same way the product's do (a product skill of the same name wins);
// the rules are in the run's brief (`rulesSection`): the agent's container has no agent directory of the person's own to put an AGENTS.md in.
//
// Everything here is derived from the trees and the library at the moment a run starts, so a commit to a skill is what the next run reads.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { skillFilePathProblem } from "../tenant/library-layout.mjs";
import { PRODUCT_REPO_ROOT, WORKER_TREES, readProductSkills, skillTreeDir } from "../tenant/skill-trees.mjs";

/** A skill name as the library makes it: the staged directory is named after it. */
const SKILL_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;

/** Files 0444, directories 0555, all the way down: the staged copy cannot be edited by the run it serves. */
function readOnlyTree(path) {
  if (lstatSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) readOnlyTree(join(path, entry));
    chmodSync(path, 0o555);
  } else {
    chmodSync(path, 0o444);
  }
}

/** Removes what `prepareWorkerSkills` staged: a read-only tree has to be made writable before it can be deleted. */
export function removeStaged(path) {
  const open = (p) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    if (!st.isDirectory()) return;
    chmodSync(p, 0o755);
    for (const entry of readdirSync(p)) open(join(p, entry));
  };
  open(path);
  rmSync(path, { recursive: true, force: true });
}

/** The worker's skill directories (existing ones only), in the order the agent should prefer them. */
export function workerSkillDirs(repoRoot = PRODUCT_REPO_ROOT) {
  return WORKER_TREES.map((tree) => skillTreeDir(tree, repoRoot)).filter((dir) => existsSync(dir));
}

/** The worker's skills with the fields a catalog needs. */
export function workerSkills(repoRoot = PRODUCT_REPO_ROOT) {
  return readProductSkills(WORKER_TREES, repoRoot).filter((skill) => !skill.error);
}

/** The omp settings overlay (YAML) that adds the trees as custom skill directories. */
export function ompSkillsOverlay(dirs) {
  return `skills:\n  customDirectories:\n${dirs.map((dir) => `    - ${JSON.stringify(dir)}`).join("\n")}\n`;
}

/**
 * The skills of the person's library a run is given, as bytes ready to write: `{ name, description, files: [{ path, data }] }`, SKILL.md at its own path. A skill whose name is not a
 * skill name, whose SKILL.md is missing, or one of whose files has a path the library would refuse, is left out whole (the service already checked all of it; this is the last check before a
 * file is written under a name or a path it gave); a file whose path differs from an earlier one (or from SKILL.md) only by case is left out alone. A name a product skill has is left out: the product's wins.
 * @param {{ skills?: Array<{ name: string, files: Array<{ path: string, content?: string, contentBase64?: string }> }> } | null | undefined} library
 * @param {Set<string>} taken
 */
export function librarySkillsOf(library, taken = new Set()) {
  const out = [];
  for (const skill of library?.skills ?? []) {
    if (typeof skill?.name !== "string" || skill.name.length > 48 || !SKILL_NAME.test(skill.name) || taken.has(skill.name) || !Array.isArray(skill.files)) continue;
    const files = [];
    // The library refuses two paths that differ only by case; this is the last check before the files are written, where a case-insensitive filesystem (a Mac's) would make the later one overwrite the earlier, SKILL.md included.
    const folded = new Set(["skill.md"]);
    let ok = true;
    for (const file of skill.files) {
      const data = typeof file?.content === "string" ? Buffer.from(file.content, "utf8") : typeof file?.contentBase64 === "string" ? Buffer.from(file.contentBase64, "base64") : null;
      if (!data || typeof file.path !== "string" || (file.path !== "SKILL.md" && skillFilePathProblem(file.path, 6))) {
        ok = false;
        break;
      }
      if (file.path !== "SKILL.md") {
        const key = file.path.toLowerCase();
        if (folded.has(key)) continue;
        folded.add(key);
      }
      files.push({ path: file.path, data });
    }
    const md = files.find((f) => f.path === "SKILL.md");
    if (!ok || !md) continue;
    let description = "";
    try {
      const front = /^---\n([\s\S]*?)\n---/.exec(md.data.toString("utf8").replace(/\r\n/g, "\n"));
      const parsed = front ? parseYaml(front[1]) : null;
      if (typeof parsed?.description === "string") description = parsed.description.trim();
    } catch {
      /* a SKILL.md that does not parse is still a skill the agent can read; it is listed with no trigger */
    }
    out.push({ name: skill.name, description, files });
  }
  return out;
}

/** Writes `skills` (from `librarySkillsOf`) under `root`, one directory each. */
function writeLibrarySkills(root, skills) {
  for (const skill of skills) {
    for (const file of skill.files) {
      const target = join(root, skill.name, file.path);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, file.data);
    }
  }
}

/** The person's always-on text of a library view (`{ profile, rules, writing }`): the three files in that order, empty ones left out. */
export function libraryRulesText(rules) {
  return ["profile", "rules", "writing"]
    .map((key) => (typeof rules?.[key] === "string" ? rules[key].trim() : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** The brief's section for the person's always-on text: the agent's container reads no always-on file of the run's own. */
export const rulesSection = (text) => (text ? `\n\n## Standing instructions of the person this assignment is for\n\nThese hold for everything you do here, before any skill.\n\n${text}\n` : "");

/**
 * Stages what one run needs and returns the pieces `startWorker` hands the supervisor: the settings
 * for omp's launch, Never throws for a missing
 * tree: a checkout with no `skills/` directory simply gives the worker no product skills.
 *
 * @param {{ stageDir: string, slug: string, repoRoot?: string, product?: boolean, library?: { skills?: Array<object>, rules?: { profile?: string, rules?: string, writing?: string } } | null }} args
 *   `product: false` leaves the product's trees out (the tenant's `skillTrees.workers: false`); `library` is what the skills service gave for the run's person.
 * @returns {{ skills: { ompConfig?: string, personDir?: string }, names: string[], staged: string[], readDirs: string[], rules: string }}
 *   `staged` are the paths created for this run, which the supervisor removes when the run ends. `readDirs` are the live skill trees omp reads in place (its overlay names them):
 *   the permission policy lets the run read them. `rules` is the person's always-on text, which the caller puts in the brief.
 */
export function prepareWorkerSkills({ stageDir, slug, repoRoot = PRODUCT_REPO_ROOT, product = true, library = null }) {
  const skills = product ? workerSkills(repoRoot) : [];
  const mine = librarySkillsOf(library, new Set(skills.map((s) => s.name)));
  const names = [...skills.map((s) => s.name), ...mine.map((s) => s.name)];
  const rules = libraryRulesText(library?.rules);
  if (skills.length === 0 && mine.length === 0 && !rules) return { skills: {}, names, staged: [], readDirs: [], rules: "" };
  mkdirSync(stageDir, { recursive: true });
  const dirs = product ? workerSkillDirs(repoRoot) : [];
  /** The person's skills, in a directory of this run that omp reads as a skill directory. */
  let personDir = null;
  if (mine.length) {
    personDir = join(stageDir, `dispatch-${slug}.person-skills`);
    removeStaged(personDir);
    // The person's skills are the person's: the root is made 0700 and left 0500, so no other user of the box reaches the copy (the files in it are read-only, as the product's staged copy).
    mkdirSync(personDir, { recursive: true, mode: 0o700 });
    writeLibrarySkills(personDir, mine);
    readOnlyTree(personDir);
    chmodSync(personDir, 0o500);
  }
  const staged = [];
  const settings = {};
  const lookIn = [...dirs, ...(personDir ? [personDir] : [])];
  if (lookIn.length) {
    const file = join(stageDir, `dispatch-${slug}.omp-skills.yml`);
    writeFileSync(file, ompSkillsOverlay(lookIn));
    settings.ompConfig = file;
    staged.push(file);
  }
  if (personDir) {
    staged.push(personDir);
    settings.personDir = personDir;
  }
  return { skills: settings, names, staged, readDirs: dirs, rules };
}
