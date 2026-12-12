// The part of the skills system that `sync-agents.mjs` (this package) and `src/services/skills`
// both need: which skill ids each voice's agent may see. It lives here, and not in
// `src/services/skills`, so the dependency runs one way (skills -> core) and `sync-agents` can
// compute the same list the running service writes without importing a service.
//
// A skill's scope is `metadata.voices` in its SKILL.md frontmatter; its id is what LibreChat's
// deployment-skill loader derives from its name, and an agent's `skills` allowlist stores
// exactly those ids.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

/** `stableObjectId` in the fork's `packages/api/src/skills/deployment.ts`: the first 24 hex
 * characters of sha1 over `deployment-skill:<name>`. */
export function deploymentSkillId(name) {
  return createHash("sha1").update(`deployment-skill:${name}`).digest("hex").slice(0, 24);
}

/** @param {Array<{name: string, voices: string[], error?: string}>} skills @param {string[]} voices */
export function skillIdsByVoice(skills, voices) {
  const out = Object.fromEntries(voices.map((v) => [v, []]));
  for (const skill of skills) {
    if (skill.error) continue;
    for (const voice of skill.voices) {
      // A name can come from two sources (a product skill and a learned one the head ignores in its favour): one id, once.
      const id = deploymentSkillId(skill.name);
      if (out[voice] && !out[voice].includes(id)) out[voice].push(id);
    }
  }
  for (const voice of voices) out[voice].sort();
  return out;
}

/** Reads `{name, voices}` for every `<dir>/<name>/SKILL.md`, synchronously and without git, for a
 * caller that only needs scope. A file it cannot parse is reported with `error`, never thrown. */
export function readSkillScopes(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith(".")) continue;
    const file = join(dir, entry, "SKILL.md");
    if (!statSync(join(dir, entry)).isDirectory() || !existsSync(file)) continue;
    const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const end = text.indexOf("\n---\n", 4);
    try {
      if (!text.startsWith("---\n") || end === -1) throw new Error("no frontmatter block");
      const fm = YAML.parse(text.slice(4, end));
      const voices = Array.isArray(fm?.metadata?.voices) ? fm.metadata.voices.filter((v) => typeof v === "string") : [];
      // The head derives the id from the frontmatter name, this list hashes the directory name: a
      // mismatch would scope the skill to an id the head never produces, so it is reported instead.
      if (fm?.name !== entry) throw new Error(`the directory is "${entry}" but the frontmatter name is "${fm?.name}"`);
      out.push({ name: entry, voices });
    } catch (err) {
      out.push({ name: entry, voices: [], error: String(err.message) });
    }
  }
  return out;
}

/**
 * The team's skills (LOR-707), `<learned working copy>/team/<name>/SKILL.md`, as `{name, voices}` entries for `skillIdsByVoice`:
 * every one goes to every voice of the tenant, because an administrator wrote it for everyone. A skill that does not parse is
 * reported with `error`, as `readSkillScopes` does.
 * @param {string} skillsDir the learned skills' working copy
 * @param {string[]} voices every voice id of the tenant
 */
export function readTeamSkillScopes(skillsDir, voices) {
  return readSkillScopes(join(skillsDir, "team")).map((skill) => ({ ...skill, voices: skill.error ? [] : [...voices] }));
}
