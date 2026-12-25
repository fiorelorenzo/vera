// Changes a voice proposes and a person accepts: to the brief, which every turn of every chat reads, so it never changes by itself
// (docs/decisions.md, "A voice reaches only the projects bound to it"). One small JSON file per project, beside its repository.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
    /**
     * `{ path, content, base, reason, actor }`, a whole new page: the newest waiting one for a page replaces the earlier one of the
     * same voice or machine. `{ kind: "entry", path, entry, quote, date, for, actor }`, a line to add from a chat (`pass.mjs`):
     * only the same line waiting for the same person is replaced.
     */
    add(id, proposal) {
      const same = (entry) =>
        proposal.kind === "entry"
          ? entry.kind === "entry" && entry.path === proposal.path && entry.for === proposal.for && entry.entry === proposal.entry
          : entry.kind !== "entry" && entry.path === proposal.path && entry.actor.voice === proposal.actor.voice && entry.actor.machine === proposal.actor.machine;
      const kept = list(id).filter((entry) => !same(entry));
      // Entries from chats are counted per person, so one member's queue never costs another theirs.
      const counted = kept.filter((entry) => (proposal.kind === "entry" ? entry.kind === "entry" && entry.for === proposal.for : entry.kind !== "entry"));
      if (counted.length >= MAX_PENDING) throw new ProjectError("too_large", `${MAX_PENDING} proposals are already waiting for this project: the person decides those first`);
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
    /** Removes a project's file of proposals. */
    destroy(id) {
      rmSync(fileOf(id), { force: true });
    },
    /** Removes, in every project, what a person being erased proposed or was to be asked; the number removed. */
    forgetPerson({ userId, email }) {
      if (!existsSync(root)) return 0;
      let removed = 0;
      for (const name of readdirSync(root).filter((file) => file.endsWith(".json"))) {
        const id = name.slice(0, -5);
        const entries = list(id);
        const kept = entries.filter((entry) => entry.for !== userId && entry.actor?.email?.toLowerCase() !== email);
        if (kept.length === entries.length) continue;
        save(id, kept);
        removed += entries.length - kept.length;
      }
      return removed;
    },
  };
}
