// Changes a voice proposes and a person accepts: to the brief, which every turn of every chat reads, so it never changes by itself
// (docs/decisions.md, "A voice reaches only the projects bound to it"). One small JSON file per project, beside its repository.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectError } from "./store.mjs";

export const MAX_PENDING = 20;

export function createProposals({ root, now = () => new Date() }) {
  const fileOf = (id) => join(root, `${id}.json`);
  const list = (id) => (existsSync(fileOf(id)) ? JSON.parse(readFileSync(fileOf(id), "utf8")) : []);
  function save(id, entries) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const temp = `${fileOf(id)}.tmp`;
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(temp, fileOf(id));
  }
  return {
    list,
    /** `{ path, content, base, reason, actor }`; the newest waiting proposal for a page replaces the earlier one of the same voice or machine. */
    add(id, proposal) {
      const kept = list(id).filter((entry) => !(entry.path === proposal.path && entry.actor.voice === proposal.actor.voice && entry.actor.machine === proposal.actor.machine));
      if (kept.length >= MAX_PENDING) throw new ProjectError("too_large", `${MAX_PENDING} proposals are already waiting for this project: the person decides those first`);
      const entry = { id: randomBytes(8).toString("hex"), at: now().toISOString(), ...proposal };
      save(id, [...kept, entry]);
      return entry;
    },
    get(id, proposalId) {
      const entry = list(id).find((candidate) => candidate.id === proposalId);
      if (!entry) throw new ProjectError("not_found", "no such proposal");
      return entry;
    },
    remove(id, proposalId) {
      save(id, list(id).filter((entry) => entry.id !== proposalId));
    },
  };
}
