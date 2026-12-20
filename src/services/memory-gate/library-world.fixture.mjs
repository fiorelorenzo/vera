// A world for the tests of the memory against rules and skills: a real skills working copy (git, the lint, the proposals) with one person's library and the team's skills, served over
// loopback HTTP through the skills service's maintenance routes, the gate's client of it, a conflict store and a fake Hindsight. Invented names throughout.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, personActor, teamActor } from "../skills/store.mjs";
import { createMaintenanceRoutes } from "../skills/maintenance-http.mjs";
import { createLibraryClient } from "./library-client.mjs";
import { createConflictStore } from "./conflicts.mjs";

export const PERSON = "65f0c1a2b3c4d5e6f7a8b9c0";
export const BANK = "notes-65f0c1a2b3c4d5e6f7a8b9c0";
export const GROUP = "team-notes";
export const NOW = Date.parse("2026-12-19T12:00:00Z");
export const DAY = 86_400_000;
export const ago = (days) => new Date(NOW - days * DAY).toISOString();
export const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

export const RULES = [
  "# Rules",
  "",
  "- Ask before sending anything in the owner's name.",
  "- Publish the social posts of the harbour client on Monday and Friday at 18:30.",
  "- Keep every answer to the owner under ten lines unless they ask for more.",
  "",
].join("\n");

export const SKILL = {
  name: "weekly-harbour-report",
  description: "Use when the weekly harbour report has to be prepared, checked and sent to the client.",
  body: [
    "Prepare the weekly harbour report in four steps.",
    "",
    "1. Collect the tide tables and the berth occupancy of the week.",
    "2. Send the finished report to the harbour client every Thursday morning before ten.",
    "3. Keep a copy of the sent report in the shared archive folder.",
  ].join("\n"),
};

export const TEAM_SKILL = {
  name: "onboarding-new-sitters",
  description: "Use when a new sitter joins the team and needs their first access to the schedule tools.",
  body: ["Welcome the new sitter and walk them through the schedule tools.", "", "Their first shift is always planned on the Tuesday of the week after they join."].join("\n"),
};

export const fact = (id, text, over = {}) => ({ id, text, fact_type: "world", tags: ["project:harbour"], entities: "", mentioned_at: ago(5), ...over });
export const POSTS_MEMORY = fact("m-posts", "On 2026-12-14 the owner moved the social posts of the harbour client to Tuesday and Thursday at 18:30 instead of Monday and Friday.", { mentioned_at: "2026-12-14T09:00:00Z" });
export const REPORT_MEMORY = fact("m-report", "The weekly harbour report now goes to the harbour client every Friday afternoon, no longer on Thursday morning.", { mentioned_at: "2026-12-12T09:00:00Z" });
export const TEAM_MEMORY = fact("m-team", "The first shift of a new sitter is planned on the Thursday of the week they join, not on the Tuesday of the week after.", { mentioned_at: "2026-12-10T09:00:00Z" });
export const UNRELATED = Array.from({ length: 40 }, (_, n) => fact(`u${n}`, `Lantern festival stall ${n} sells walnut bread and quartz candles near the orchard fence ${n}.`));

export const REPLACEMENT = {
  "m-posts": { reason: "The rule publishes on Monday and Friday, the memory moved the posts to Tuesday and Thursday.", replacement: "- Publish the social posts of the harbour client on Tuesday and Thursday at 18:30." },
  "m-report": { reason: "The skill sends the report on Thursday morning, the memory moved it to Friday afternoon.", replacement: "2. Send the finished report to the harbour client every Friday afternoon." },
  "m-team": { reason: "The skill plans the first shift on Tuesday of the next week, the memory says Thursday of the same week.", replacement: "Their first shift is always planned on the Thursday of the week they join." },
};

/**
 * The memory model double: a candidate whose memory is in `table` contradicts, the others do not. The proof of a contradiction (`confirm_contradiction`) quotes the whole text of the memory
 * and of the passage unless the table's `proof` for that memory says otherwise (an object of quotes, or `null` for none).
 */
export function modelDouble(table = REPLACEMENT, { skip = [] } = {}) {
  const asked = [];
  const proofs = [];
  const requests = [];
  const callModel = async (request) => {
    const text = request.messages[0].content;
    requests.push(text);
    if (request.toolChoice === "confirm_contradiction") {
      const [, id, memory] = /^A \[([^\]]+)\] \([^)]*\) (.*)\nB \([^)]*\) (.*)$/s.exec(text).slice(0, 3);
      const passage = /\nB \([^)]*\) (.*)$/s.exec(text)[1];
      proofs.push(id);
      const given = table[id]?.proof;
      const input = given === null ? { attribute: "", quoteA: "", quoteB: "" } : given ?? { attribute: "the shared point", quoteA: memory, quoteB: passage, valueA: memory.trim().split(" ").slice(-2).join(" "), valueB: passage.trim().split(" ").slice(-2).join(" ") };
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }] };
    }
    const verdicts = [];
    for (const m of text.matchAll(/(C\d+)\nMEMORY \[([^\]]+)\]/g)) {
      asked.push(m[2]);
      if (skip.includes(m[2])) continue;
      const given = table[m[2]];
      verdicts.push({ candidate: m[1], ...(given ? { contradicts: true, sameSubject: true, bothCanHold: false, ...given } : { contradicts: false, sameSubject: false, bothCanHold: true }) });
    }
    return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { verdicts } }] };
  };
  return { callModel, asked, proofs, requests };
}

export function fakeHindsight() {
  const calls = [];
  const call = async (method, path, options = {}) => {
    calls.push({ method, path, body: options.body });
    return {};
  };
  return { call, calls, patches: () => calls.filter((c) => c.method === "PATCH") };
}

/** A real skills store with the person's library, served over loopback HTTP, and the gate's client of it. */
/** `writtenAt` dates the commits that write the rules and skills (older than every memory below by default), so a test chooses which of a memory and a text is the newer. */
export async function withWorld({ rules = RULES, skill = SKILL, team = TEAM_SKILL, bank = BANK, writtenAt = "2026-11-02T10:00:00Z" } = {}, run) {
  const dir = mkdtempSync(join(tmpdir(), "memory-library-"));
  const stateDir = mkdtempSync(join(tmpdir(), "memory-library-state-"));
  const store = createStore({ dir, knownVoices: ["chat"] });
  await store.init();
  const lib = store.library(PERSON);
  const kept = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = writtenAt;
  try {
    if (rules) await lib.rules.write("rules.md", rules, personActor(PERSON), { why: "the owner's rules" });
    if (skill) await lib.write(skill, personActor(PERSON), { why: "a skill the owner wrote" });
    if (team) await store.teamWrite(team, teamActor("admin@example.com"), { why: "the team's skill" });
  } finally {
    for (const [name, value] of [["GIT_AUTHOR_DATE", kept.author], ["GIT_COMMITTER_DATE", kept.committer]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const handle = createMaintenanceRoutes({ store });
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const library = createLibraryClient({ url: `http://127.0.0.1:${server.address().port}`, token: () => "service-token-for-the-test", personKeyOf: (named) => (named === bank ? PERSON : null) });
  const conflicts = createConflictStore(join(stateDir, "conflicts"));
  const hindsight = fakeHindsight();
  try {
    await run({ store, lib, dir, library, conflicts, hindsight, url: `http://127.0.0.1:${server.address().port}`, personKeyOf: (named) => (named === bank ? PERSON : null) });
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
}


