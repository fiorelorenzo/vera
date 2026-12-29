// A person's library in their export (`../../erasure`): every file of it as it is, which is Markdown and the scripts beside it.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { PEOPLE_DIRNAME } from "../../tenant/library-layout.mjs";
import { userKeyOf } from "../../tenant/memory-bank.mjs";

/** @param {{ dir: string }} deps the skills' working copy */
export const skillsExporters = ({ dir }) => ({
  skills: ({ userId }, out) => out.tree("skills", join(dir, PEOPLE_DIRNAME, userKeyOf(userId))),
});

/** The team's library: everything but the people's own, which each of them has in their folder. @param {{ dir: string }} deps */
export const teamSkillsExporters = ({ dir }) => ({
  async "team-skills"(_person, out) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === PEOPLE_DIRNAME || entry.name === ".git") continue;
      if (entry.isDirectory()) await out.tree(`skills/${entry.name}`, join(dir, entry.name));
      else if (entry.isFile()) await out.copy(`skills/${entry.name}`, join(dir, entry.name), dir);
    }
  },
});
