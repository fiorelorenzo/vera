// The product's own skills: trees under `<repo>/skills`, one per audience, each in
// the layout the head's deployment-skill loader and every coding agent already read,
// `<tree>/<name>/SKILL.md` plus optional `references/*.md`.
//
//   shared/   procedures the head (Vera's voices) and a person's own machines follow
//   head/     procedures only the head's voices follow
//   admin/    procedures the head's voices follow for the owner and administrators only (`DEPLOYMENT_SKILLS_OWNER_DIRS`)
//
// Who loads what: the head mounts the three next to the installation's learned skills
// (which stay in their own per-installation git repo, `docs/develop/skills.md`); a person's machines get
// `shared` through the library bundle. A skill names its tree in
// `metadata.audience` (the lint checks it equals the directory) and may narrow the head's voices
// with `metadata.voices`; absent, every voice the tenant lets see product skills does.
//
// This module is the one reader of those trees. `sync-agents.mjs` and the skills service use it to
// put the product skills' ids into each voice's allowlist, `render` uses it to know what to mount,
// and the lint (`src/services/skills/lint-trees.mjs`) uses it for the file walk.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { PEOPLE_DIRNAME } from "./library-layout.mjs";

export const SKILL_TREES = Object.freeze(["shared", "head", "admin"]);
/** The trees the head mounts, in load order: product names win over a learned skill of the same name. */
export const HEAD_TREES = Object.freeze(["shared", "head", "admin"]);
/** The head's trees only an administrator resolves. */
export const ADMIN_TREES = Object.freeze(["admin"]);
/** The trees a person's machines get. */
export const MACHINE_TREES = Object.freeze(["shared"]);

/** This checkout's repo root (`src/tenant/../..`): where `skills/` lives. */
export const PRODUCT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function skillTreesRoot(repoRoot = PRODUCT_REPO_ROOT) {
  return join(repoRoot, "skills");
}

export function skillTreeDir(tree, repoRoot = PRODUCT_REPO_ROOT) {
  if (!SKILL_TREES.includes(tree)) throw new Error(`unknown skill tree "${tree}" (have: ${SKILL_TREES.join(", ")})`);
  return join(skillTreesRoot(repoRoot), tree);
}

/** The head's product directories, in load order, or none when the tenant turns the head's product skills off. */
export function headTreeDirs(tenant, repoRoot = PRODUCT_REPO_ROOT) {
  return tenant.skillTrees?.head === false ? [] : HEAD_TREES.map((tree) => skillTreeDir(tree, repoRoot));
}

/**
 * Every `<dir>/<name>/SKILL.md` of the given trees, parsed for the fields this system reads. A file
 * that does not parse is reported with `error`, never thrown, so one bad file cannot stop a render
 * or a sync (the lint is what refuses it).
 * @returns {Array<{name: string, tree: string, file: string, dir: string, description: string, audience: string|null, voices: string[]|null, error?: string}>}
 */
export function readProductSkills(trees = SKILL_TREES, repoRoot = PRODUCT_REPO_ROOT) {
  const out = [];
  for (const tree of trees) {
    const root = skillTreeDir(tree, repoRoot);
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root).sort()) {
      if (entry.startsWith(".")) continue;
      const dir = join(root, entry);
      const file = join(dir, "SKILL.md");
      if (!statSync(dir).isDirectory() || !existsSync(file)) continue;
      const base = { name: entry, tree, file, dir, description: "", audience: null, voices: null };
      try {
        const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
        const end = text.indexOf("\n---\n", 4);
        if (!text.startsWith("---\n") || end === -1) throw new Error("no frontmatter block");
        const fm = YAML.parse(text.slice(4, end));
        if (fm?.name !== entry) throw new Error(`the directory is "${entry}" but the frontmatter name is "${fm?.name}"`);
        const voices = fm?.metadata?.voices;
        out.push({
          ...base,
          description: typeof fm.description === "string" ? fm.description.trim() : "",
          audience: typeof fm?.metadata?.audience === "string" ? fm.metadata.audience : null,
          voices: Array.isArray(voices) ? voices.filter((v) => typeof v === "string") : null,
        });
      } catch (err) {
        out.push({ ...base, error: String(err.message) });
      }
    }
  }
  return out;
}

/** The voices a tenant lets see product skills at all: `skillTrees.voices` when it is set (an empty list means none), else every voice. */
export function productSkillVoices(tenant) {
  const all = tenant.voices.map((v) => v.id);
  const named = tenant.skillTrees?.voices;
  return named === undefined ? all : all.filter((id) => named.includes(id));
}

/**
 * The head's product skills as `{name, voices}` entries, the shape `skillIdsByVoice` takes next to
 * the learned skills: a skill that names `metadata.voices` goes to those of them the tenant lets
 * see product skills, one that names none goes to all of them. Empty when the tenant turned the
 * head's trees off.
 */
export function headSkillScopes(tenant, repoRoot = PRODUCT_REPO_ROOT) {
  if (tenant.skillTrees?.head === false) return [];
  const eligible = productSkillVoices(tenant);
  return readProductSkills(HEAD_TREES, repoRoot)
    .filter((skill) => !skill.error)
    .map((skill) => ({ name: skill.name, voices: skill.voices?.length ? skill.voices.filter((v) => eligible.includes(v)) : eligible }));
}

/** Where compose mounts the repo's `skills/` and the skills service's working copy inside the head. */
export const PRODUCT_SKILLS_MOUNT = "/skills-product";
export const SKILLS_MOUNT = "/skills";
/** The team's skills are a directory of the working copy: `<working copy>/team/<name>/SKILL.md`. */
export const TEAM_SKILLS_DIRNAME = "team";
export const TEAM_SKILLS_MOUNT = `${SKILLS_MOUNT}/${TEAM_SKILLS_DIRNAME}`;
/** Each person's library is the `people` directory of the same working copy: `<working copy>/people/<person key>/{skills,rules}`. */
export const PEOPLE_SKILLS_MOUNT = `${SKILLS_MOUNT}/${PEOPLE_DIRNAME}`;

/**
 * The directories `DEPLOYMENT_SKILLS_DIR` lists inside the head, in the order the loader reads them
 * (the product's first, so its names win), or none when the tenant has neither the product trees
 * nor the skills feature. The team's skills come after the product's, so every person and voice resolves them. The working
 * copy's top level is not listed (nothing is learned there any more; each person's skills are read from the people directory,
 * `DEPLOYMENT_SKILLS_PEOPLE_DIR`, for that person alone).
 */
export function containerSkillDirs(tenant) {
  const dirs = tenant.skillTrees?.head === false ? [] : HEAD_TREES.map((tree) => `${PRODUCT_SKILLS_MOUNT}/${tree}`);
  if (tenant.features?.skills) dirs.push(TEAM_SKILLS_MOUNT);
  return dirs;
}

/** Those of `containerSkillDirs` a person resolves only as the owner or an administrator. */
export function containerAdminSkillDirs(tenant) {
  return tenant.skillTrees?.head === false ? [] : ADMIN_TREES.map((tree) => `${PRODUCT_SKILLS_MOUNT}/${tree}`);
}
