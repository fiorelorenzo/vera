// The same reads as the library client (`library-client.mjs`: `hasLibrary`, `texts`, `teamSkills`), straight from a skills working copy laid out as the skills service keeps it
// (`people/<key>/{rules,machines,skills}/...`, `team/<name>/SKILL.md`, `src/tenant/library-layout.mjs`), with no service in between. For the dry run (`conflicts-dry-run.mjs --library-dir`)
// against a service that does not have the maintenance routes yet. It only reads: files, and `git log` (without optional locks, so not even the index is touched) for the date each text last
// changed, the date the service itself gives. It has no write method at all.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { RULE_FILES, isMachineId, libraryRel, librarySkillsRel, machineNotesRel, rulesRel } from "../../tenant/library-layout.mjs";
import { isValidSkillName } from "../skills/lint.mjs";
import { SKILL_FILE, readSkillMd } from "../skills/skill-format.mjs";

const exec = promisify(execFile);

/**
 * @param {object} options
 * @param {string} options.dir - the working copy's root.
 * @param {(bank: string) => string|null} options.personKeyOf - the library key of a person's bank, null for any other.
 */
export function createLibraryDirClient({ dir, personKeyOf }) {
  const read = (rel) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : "");
  /** When `rel` last changed: its last commit, else its modification time, else null. */
  async function changed(rel) {
    try {
      const { stdout } = await exec("git", ["-c", "safe.directory=*", "--no-optional-locks", "-C", dir, "log", "-1", "--format=%cI", "--", rel]);
      if (stdout.trim()) return stdout.trim();
    } catch {
      /* not a git working copy, or no git: the file's own time */
    }
    try {
      return statSync(join(dir, rel)).mtime.toISOString();
    } catch {
      return null;
    }
  }
  const namesIn = (rel) => {
    const root = join(dir, rel);
    return existsSync(root) ? readdirSync(root).filter((name) => isValidSkillName(name) && existsSync(join(root, name, SKILL_FILE))).sort() : [];
  };
  async function skillsIn(rel, scope) {
    const out = [];
    for (const name of namesIn(rel)) {
      const parsed = readSkillMd(read(`${rel}/${name}/${SKILL_FILE}`));
      if (parsed.error || parsed.name !== name) continue;
      out.push({ scope, name, description: parsed.description, body: parsed.body, updatedAt: await changed(`${rel}/${name}`) });
    }
    return out;
  }
  return {
    hasLibrary: (bank) => personKeyOf(bank) !== null,
    async texts(bank) {
      const key = personKeyOf(bank);
      if (!key) throw Object.assign(new Error("this archive has no library"), { status: 404 });
      const targets = RULE_FILES.map((f) => ({ target: `rules/${f}`, rel: rulesRel(key, f) }));
      const machines = join(dir, libraryRel(key), "machines");
      if (existsSync(machines)) for (const m of readdirSync(machines).sort()) if (isMachineId(m)) targets.push({ target: `machines/${m}/notes.md`, rel: machineNotesRel(key, m) });
      const rules = [];
      for (const { target, rel } of targets) {
        const text = read(rel);
        if (text.trim() !== "") rules.push({ target, text, updatedAt: await changed(rel) });
      }
      return { key, rules, skills: await skillsIn(librarySkillsRel(key), "library") };
    },
    teamSkills: () => skillsIn("team", "team"),
  };
}
