// The one JSON a machine reads to stay in step (LOR-923): its view of the library and nothing else. For the machine the head's relay
// names (`x-assistant-machine`, set only after the machine's key was checked) it holds the person's skills that reach coding agents (on
// every machine or on this one), the product's `shared` and `worker` skills, the person's three rules files and this machine's own notes.
// Another machine's notes, a skill that is not for coding agents and anything the machine was not given (`receives`) are never in it.
//
// `revision` is the first 12 characters of the SHA-256 of that content: it changes when, and only when, something the machine would write
// to disk changes, and it names the tree the client writes. `library` is the commit of the newest change to the person's library (the
// head of `GET /v1/library/history`), which the client reports as the revision it synced against, so the page can say whether the machine is
// up to date. The ETag covers both, so a change anywhere in the library (even to another machine's notes) is a new answer carrying the new
// head, and a sync that finds nothing new moves no bytes. There is no clock or counter in the body.
import { createHash } from "node:crypto";
import { PRODUCT_REPO_ROOT, WORKER_TREES, readProductSkills } from "@assistant/core/skill-trees.mjs";
import { LIBRARY_LIMITS } from "./lint.mjs";
import { readSkillFolder } from "./library-files.mjs";

/** The product's skills a coding agent gets: its `shared` and `worker` trees, `shared` first, a name once. */
export function productBundleSkills(repoRoot = PRODUCT_REPO_ROOT) {
  const seen = new Set();
  const out = [];
  for (const skill of readProductSkills(WORKER_TREES, repoRoot)) {
    if (skill.error || seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push({ name: skill.name, origin: "product", files: readSkillFolder(skill.dir, { maxFileBytes: LIBRARY_LIMITS.fileBytes }) });
  }
  return out;
}

/**
 * @param {{ lib: ReturnType<ReturnType<import("./library.mjs").createLibraries>["of"]>, machine: string, receives: {memory: boolean, skills: boolean, rules: boolean}, repoRoot?: string, team?: Array<{name: string, files: object[]}> }} args
 * @returns {Promise<{ revision: string, etag: string, body: object }>}
 */
export async function buildBundle({ lib, machine, receives, repoRoot = PRODUCT_REPO_ROOT, team = [] }) {
  const mine = lib.bundle({ machine, skills: receives.skills, rules: receives.rules });
  // A name is in a bundle once, and the head's own order decides whose it is: the product's skills load first, then the team's, then the
  // person's (a library skill cannot take such a name when it is written, but a product or team skill added later can meet an old one).
  const skills = [];
  const skipped = [];
  if (receives.skills) {
    const owner = new Map();
    for (const skill of [...productBundleSkills(repoRoot), ...team.map((s) => ({ ...s, origin: "team" })), ...mine.skills]) {
      const winner = owner.get(skill.name);
      if (winner) skipped.push({ name: skill.name, origin: skill.origin, reason: `${winner === "product" ? "the product" : "the team"} has a skill of that name` });
      else {
        owner.set(skill.name, skill.origin);
        skills.push(skill);
      }
    }
  }
  const content = {
    machine,
    receives: { memory: receives.memory, skills: receives.skills, rules: receives.rules },
    skills,
    skipped,
    rules: mine.rules,
  };
  const library = (await lib.history({ limit: 1 }))[0]?.commit ?? null;
  const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  const tag = createHash("sha256").update(`${hash}\n${library}`).digest("hex");
  return { revision: hash.slice(0, 12), etag: `"${tag}"`, body: { revision: hash.slice(0, 12), library, ...content } };
}
