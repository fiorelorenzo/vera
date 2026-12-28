// Changes a voice proposes and a person accepts: to the brief, which every turn of every chat reads, so it changes by itself only
// once, when its owner first says what a new project is about (docs/develop/decisions.md, "A project starts from its name"). One small JSON file per project, beside its repository.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectError } from "./store.mjs";

export const MAX_PENDING = 20;

export function createProposals({ root, now = () => new Date() }) {
  const fileOf = (id) => join(root, `${id}.json`);
  /* A file of its own, which holds nothing of anybody: that the one unasked write of the brief is over (`projects.mjs`). */
  const spentFile = (id) => join(root, `${id}.first-brief`);
  /* The owner sent an answer on the question's screen: when, and a digest of the words, never the words. */
  const armedFile = (id) => join(root, `${id}.first-brief-armed`);
  const list = (id) => (existsSync(fileOf(id)) ? JSON.parse(readFileSync(fileOf(id), "utf8")) : []);
  /** The projects that have a file of proposals. */
  const ids = () => (existsSync(root) ? readdirSync(root).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)) : []);
  /** Each project's proposals, with the ones that are not this person's. */
  const split = ({ userId, addresses }) => {
    return ids()
      .map((id) => {
        const entries = list(id);
        return [id, entries, entries.filter((entry) => entry.for !== userId && !addresses.includes(entry.actor?.email?.toLowerCase()))];
      });
  };
  function save(id, entries) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const temp = `${fileOf(id)}.tmp`;
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(temp, fileOf(id));
  }
  return {
    ids,
    list,
    firstBriefSpent: (id) => existsSync(spentFile(id)),
    firstBriefArmed: (id) => (existsSync(armedFile(id)) ? JSON.parse(readFileSync(armedFile(id), "utf8")) : null),
    armFirstBrief(id, armed) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(armedFile(id), JSON.stringify(armed), { mode: 0o600 });
    },
    spendFirstBrief(id) {
      rmSync(armedFile(id), { force: true });
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(spentFile(id), "", { mode: 0o600 });
    },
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
      rmSync(spentFile(id), { force: true });
      rmSync(armedFile(id), { force: true });
    },
    /** Removes, in every project, what a person being erased proposed or was to be asked; the number removed. */
    forgetPerson(person) {
      let removed = 0;
      for (const [id, entries, kept] of split(person)) {
        if (kept.length === entries.length) continue;
        save(id, kept);
        removed += entries.length - kept.length;
      }
      return removed;
    },
    /** How many proposals are theirs. */
    countOf: (person) => split(person).reduce((sum, [, entries, kept]) => sum + entries.length - kept.length, 0),
  };
}
