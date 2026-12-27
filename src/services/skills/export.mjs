// A person's library in their export (`../../erasure`): every file of it as it is, which is Markdown and the scripts beside it.
import { join } from "node:path";
import { PEOPLE_DIRNAME } from "../../tenant/library-layout.mjs";
import { userKeyOf } from "../../tenant/memory-bank.mjs";

/** @param {{ dir: string }} deps the skills' working copy */
export const skillsExporters = ({ dir }) => ({
  skills: ({ userId }, out) => out.tree("skills", join(dir, PEOPLE_DIRNAME, userKeyOf(userId))),
});
