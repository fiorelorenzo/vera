#!/usr/bin/env node
// The one lint for the product's two skill trees (`skills/shared`, `skills/head`).
// It is the same gate every learned skill passes (`lintSkill`: a `Use when` trigger, bounded
// size, no credentials, no addresses, no em dashes, no crude injection payloads) plus what only a
// product skill has to satisfy:
//
//   - the layout the head's loader and every coding agent read, exactly `<tree>/<name>/SKILL.md` and
//     optional flat `references/*.md`: anything else in a tree is something the loader silently ignores;
//   - frontmatter of `name`, `description` and `metadata` alone, `metadata` of `audience` and an optional
//     `voices` list alone, so nothing loads with a warning on every reload;
//   - `metadata.audience` equals the tree it sits in;
//   - one name across the two trees, because a learned skill, a Claude Code plugin and omp's custom
//     directories all resolve by name;
//   - a `skill://<name>` link points at a skill the same audience can read (a `shared` skill never links a
//     `head` one);
//   - neutrality: no person, client, host or path of any one installation. The product is built so it can
//     go public; what is true of one installation lives in that installation's tenant directory, learned
//     skills or personal corpus, never here. Which names count is read from the installation (the tenants
//     root and `VERA_NEUTRALITY_TERMS`, `installationTerms`), so this file names none.
//
// Usage: node lint-trees.mjs [--root <vera checkout>]   exit 0 clean, 1 problems, 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { tenantsRoot } from "../../tenant/install.mjs";
import { PRODUCT_REPO_ROOT, SKILL_TREES, skillTreeDir } from "../../tenant/skill-trees.mjs";
import { GUIDE_SKILLS } from "./guide.mjs";
import { LIBRARY_LIMITS, lintSkill } from "./lint.mjs";
import { parseSkillMd } from "./skill-format.mjs";

/** Trees a skill in `tree` may link to with `skill://`. */
const LINKABLE = { shared: ["shared"], head: ["shared", "head"], admin: ["shared", "head", "admin"] };

/** A guide skill's references are the pages of the guide, one per page and language, not a skill's own few. */
const GUIDE_NAMES = new Set(Object.values(GUIDE_SKILLS).map((skill) => skill.name));

// What makes a skill one installation's own that holds for any installation: a path on a machine, a retired orchestrator.
// Case-insensitive; each entry is a pattern with the reason shown when it is found.
const GENERIC_NEUTRALITY = [
  [/\/home\/[a-z]|~\/\.config\/[a-z]|~\/\.omp\b|~\/\.claude\b|~\/projects\b/i, "a path on one machine"],
  [/\borca\b/i, "a retired orchestrator"],
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stringsIn = (value) => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : []);

/**
 * The names this installation's product skills must not carry, from configuration and never from product code: every
 * tenant under the tenants root contributes its id, its persona's and owner's names, its brand's names and the labels of
 * its domain; `VERA_NEUTRALITY_TERMS` (comma separated, an install setting) adds anything else (a host, a project, a client).
 * Terms shorter than four characters are ignored: they would match inside ordinary words.
 * @returns {Array<[RegExp, string]>}
 */
export function installationTerms(env = process.env) {
  const terms = new Map();
  const add = (term, why) => {
    const t = String(term ?? "").trim();
    if (t.length >= 4 && !terms.has(t.toLowerCase())) terms.set(t.toLowerCase(), [t, why]);
  };
  const root = tenantsRoot(env);
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const file = join(root, entry.name, "tenant.yaml");
      if (!entry.isDirectory() || !existsSync(file)) continue;
      let raw;
      try {
        raw = parseYaml(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      add(raw?.id, "a tenant of this installation");
      add(raw?.persona?.name, "a persona of this installation");
      add(raw?.owner?.name, "a person this installation answers to");
      for (const name of stringsIn(raw?.brand?.pwa?.name)) add(name, "a brand of this installation");
      for (const name of stringsIn(raw?.brand?.pwa?.shortName)) add(name, "a brand of this installation");
      // The registrable label of the tenant's domain (the label before the last one: `harborline` for `chat.harborline.io`).
      const labels = String(raw?.domain ?? "").split(".");
      if (labels.length >= 2) add(labels.at(-2), "a host of this installation");
    }
  }
  for (const term of String(env.VERA_NEUTRALITY_TERMS ?? "").split(",")) add(term, "named in this installation's neutrality terms");
  return [...terms.values()].map(([term, why]) => [new RegExp(`\\b${escapeRegExp(term)}\\b`, "i"), why]);
}

const ALLOWED_TOP = new Set(["name", "description", "metadata"]);
const ALLOWED_META = new Set(["audience", "voices"]);

function listTree(tree, repoRoot) {
  const root = skillTreeDir(tree, repoRoot);
  if (!existsSync(root)) return { root, entries: [], strays: [] };
  const entries = [];
  const strays = [];
  for (const entry of readdirSync(root).sort()) {
    if (entry.startsWith(".")) continue;
    const path = join(root, entry);
    if (!statSync(path).isDirectory()) strays.push(`${tree}/${entry}: a file at the top of a tree is ignored by the loader`);
    else if (!existsSync(join(path, "SKILL.md"))) strays.push(`${tree}/${entry}: a directory without SKILL.md is ignored by the loader (a group directory would hide the skills inside it)`);
    else entries.push(entry);
  }
  return { root, entries, strays };
}

function readReferences(dir, label, problems) {
  const refDir = join(dir, "references");
  if (!existsSync(refDir)) return [];
  const refs = [];
  for (const file of readdirSync(refDir).sort()) {
    const path = join(refDir, file);
    if (statSync(path).isDirectory()) {
      problems.push(`${label}: references/${file} is a directory; references are flat .md files`);
      continue;
    }
    refs.push({ name: file, content: readFileSync(path, "utf8") });
  }
  return refs;
}

/**
 * @param {string} [repoRoot]
 * @param {{ terms?: Array<[RegExp, string]> }} [options]  `terms` defaults to `installationTerms()`
 * @returns {{problems: string[], skills: Array<{name: string, tree: string}>}}
 */
export function lintTrees(repoRoot = PRODUCT_REPO_ROOT, { terms = installationTerms() } = {}) {
  const neutrality = [...GENERIC_NEUTRALITY, ...terms];
  const problems = [];
  const skills = [];
  const owner = new Map();
  const parsed = [];

  for (const tree of SKILL_TREES) {
    const { root, entries, strays } = listTree(tree, repoRoot);
    problems.push(...strays);
    for (const name of entries) {
      const label = `${tree}/${name}`;
      const dir = join(root, name);
      const result = parseSkillMd(readFileSync(join(dir, "SKILL.md"), "utf8"));
      if (result.error) {
        problems.push(`${label}: ${result.error}`);
        continue;
      }
      const { frontmatter: fm, body } = result;
      for (const key of Object.keys(fm)) if (!ALLOWED_TOP.has(key)) problems.push(`${label}: frontmatter key "${key}" is not allowed (only name, description, metadata)`);
      const meta = fm.metadata && typeof fm.metadata === "object" && !Array.isArray(fm.metadata) ? fm.metadata : null;
      if (!meta) problems.push(`${label}: metadata with an audience is required`);
      for (const key of Object.keys(meta ?? {})) if (!ALLOWED_META.has(key)) problems.push(`${label}: metadata key "${key}" is not allowed (only audience, voices)`);
      if (meta && meta.audience !== tree) problems.push(`${label}: metadata.audience is "${meta.audience}" but the skill sits in ${tree}/`);
      if (fm.name !== name) problems.push(`${label}: the directory is "${name}" but the frontmatter name is "${fm.name}"`);
      if (owner.has(name)) problems.push(`${label}: the name is already used by ${owner.get(name)}/${name}; names are unique across the two trees`);
      else owner.set(name, tree);

      const references = readReferences(dir, label, problems);
      const own = lintSkill(
        { name, description: fm.description, body, voices: meta?.voices, references },
        { knownVoices: null, requireVoices: false, ...(GUIDE_NAMES.has(name) ? { limits: { references: LIBRARY_LIMITS.references * 3 } } : {}) },
      );
      for (const p of own) problems.push(`${label}: ${p}`);

      const texts = [["SKILL.md", `${fm.description}\n${body}`], ...references.map((r) => [`references/${r.name}`, r.content])];
      for (const [where, text] of texts) {
        for (const [pattern, why] of neutrality) {
          const hit = text.match(pattern);
          if (hit) problems.push(`${label}: ${where} contains "${hit[0]}", ${why}; the product trees name no installation`);
        }
      }
      parsed.push({ tree, name, texts });
      skills.push({ name, tree });
    }
  }

  // Links are checked after every name is known.
  for (const { tree, name, texts } of parsed) {
    for (const [where, text] of texts) {
      for (const [, target] of text.matchAll(/skill:\/\/([a-z][a-z0-9-]*)/g)) {
        const targetTree = owner.get(target);
        if (!targetTree) problems.push(`${tree}/${name}: ${where} links skill://${target}, which is in no product tree`);
        else if (!LINKABLE[tree].includes(targetTree)) problems.push(`${tree}/${name}: ${where} links skill://${target} (${targetTree}/), which a ${tree} reader does not load`);
      }
    }
  }
  return { problems, skills };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && !(args.length === 2 && args[0] === "--root")) {
    console.error("usage: lint-trees.mjs [--root <vera checkout>]");
    process.exit(2);
  }
  const root = args.length ? resolve(args[1]) : PRODUCT_REPO_ROOT;
  const { problems, skills } = lintTrees(root);
  for (const p of problems) console.error(`skill trees: ${p}`);
  console.log(`${skills.length} product skill(s) linted (${SKILL_TREES.map((t) => `${t}: ${skills.filter((s) => s.tree === t).length}`).join(", ")}), ${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
}
