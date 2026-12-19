// What the memory cleanup may ask of the skills service (`maintenance-http.mjs`) and what it may not: it opens proposals and reads, and its answers carry out a person's decision. Real git, real HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillError, cleanupActor, createStore, personActor, teamActor } from "./store.mjs";
import { createMaintenanceRoutes } from "./maintenance-http.mjs";

const A = "65f0c1a2b3c4d5e6f7a8b9c0";
const refused = (promise, pattern) => assert.rejects(promise, (err) => err instanceof SkillError && pattern.test(`${err.message} ${err.problems.join(" ")}`));

async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), "skills-maintenance-"));
  const store = createStore({ dir, knownVoices: ["chat"] });
  await store.init();
  const handle = createMaintenanceRoutes({ store });
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  try {
    await fn({ store, call });
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the cleanup reads a person's always-on text and skills in full, with the date of each, and the team's skills", async () => {
  await withService(async ({ store, call }) => {
    const lib = store.library(A);
    await lib.rules.write("rules.md", "Ask before sending anything in the owner's name.\n", personActor(A), { why: "rules" });
    await lib.notes.write("devbox", "Node 22 is the default on this machine.\n", personActor(A));
    await lib.write({ name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read this turn.", body: "Read the `ci` check on the PR before saying it is green." }, personActor(A), { why: "a lesson" });
    await store.teamWrite({ name: "greeting-new-clients", description: "Use when a client writes in for the first time and nobody has answered them yet.", body: "Greet them by name." }, teamActor("admin@example.com"), { why: "team" });
    const texts = await call("GET", `/v1/maintenance/people/${A}/texts`);
    assert.equal(texts.status, 200);
    assert.deepEqual(texts.json.rules.map((r) => r.target).sort(), ["machines/devbox/notes.md", "rules/rules.md"], "only the files that have text");
    assert.ok(texts.json.rules.every((r) => /^\d{4}-\d\d-\d\dT/.test(r.updatedAt)));
    assert.deepEqual(texts.json.skills.map((s) => [s.scope, s.name, s.body]), [["library", "checking-ci-before-merge", "Read the `ci` check on the PR before saying it is green."]]);
    const team = await call("GET", "/v1/maintenance/team/skills");
    assert.deepEqual(team.json.skills.map((s) => [s.scope, s.name]), [["team", "greeting-new-clients"]]);
    assert.equal((await call("GET", "/v1/maintenance/people/not%20a%20key/texts")).status, 400);
  });
});

test("the cleanup opens a proposal with its evidence, never changes a rule, and the same reference is the same proposal", async () => {
  await withService(async ({ store, call }) => {
    const lib = store.library(A);
    await lib.rules.write("rules.md", "Ask before deploying.\n", personActor(A));
    const body = { target: "rules/rules.md", before: "Ask before deploying.", after: "Ask before deploying to production.", why: "a memory says so", evidence: { memory: { id: "m1", text: "the memory", date: "2026-12-10T00:00:00.000Z" }, rule: { target: "rules/rules.md", text: "Ask before deploying." } }, ref: "0123456789abcdef" };
    const first = await call("POST", `/v1/maintenance/people/${A}/proposals`, body);
    assert.equal(first.status, 200);
    const again = await call("POST", `/v1/maintenance/people/${A}/proposals`, body);
    assert.equal(again.json.id, first.json.id);
    assert.equal((await lib.proposals.list()).length, 1);
    const [proposal] = await lib.proposals.list();
    assert.equal(proposal.by, `cleanup:${A}`);
    assert.equal(proposal.evidence.memory.id, "m1");
    assert.equal((await lib.rules.get()).files.rules, "Ask before deploying.\n", "nothing changed before the person decides");
    // The person's answer, carried out for them.
    assert.equal((await call("GET", `/v1/maintenance/people/${A}/proposals/${first.json.id}`)).json.proposal.state, "open");
    assert.equal((await call("POST", `/v1/maintenance/people/${A}/proposals/${first.json.id}`, { decision: "approve", why: "answered" })).json.state, "approved");
    assert.equal((await lib.rules.get()).files.rules, "Ask before deploying to production.\n");
  });
});

test("the cleanup's own actor writes nothing: not a rule, not a skill, not a decision", async () => {
  await withService(async ({ store }) => {
    const lib = store.library(A);
    const cleanup = cleanupActor(A);
    await refused(lib.rules.write("rules.md", "Anything.\n", cleanup), /not this person's library/);
    await refused(lib.notes.write("devbox", "Anything.\n", cleanup), /not this person's library/);
    await refused(lib.write({ name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read this turn.", body: "Read it." }, cleanup), /not this person's library/);
    await lib.rules.write("rules.md", "Ask before deploying.\n", personActor(A));
    const { id } = await lib.proposals.create({ target: "rules/rules.md", before: "Ask before deploying.", after: "Ask before deploying to production.", why: "x" }, cleanup);
    await refused(lib.proposals.decide(id, "approve", cleanup), /not this person's library/);
    await refused(lib.proposals.create({ target: "rules/rules.md", before: "Ask before deploying.", after: "Ask always.", why: "x" }, cleanupActor("65f0c1a2b3c4d5e6f7a8b9c1")), /not this person's library/);
  });
});

test("the texts route reads the dates in one git pass however big the library is, and the dates are the ones a list gives", async () => {
  await withService(async ({ store, call }) => {
    const lib = store.library(A);
    const body = (i) => `---\nname: skill-${i}\ndescription: Use when case number ${i} comes up in a conversation with a person.\n---\n\nBody ${i}.\n`;
    const skillPath = (i) => join(store.dir, "people", A, "skills", `skill-${i}`);
    const commitRange = (from, to, msg, date) => {
      for (let i = from; i < to; i++) {
        mkdirSync(skillPath(i), { recursive: true });
        writeFileSync(join(skillPath(i), "SKILL.md"), body(i));
      }
      const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      execFileSync("git", ["add", "-A"], { cwd: store.dir, env });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", msg], { cwd: store.dir, env });
    };
    commitRange(0, 150, "first", "2026-01-01T10:00:00Z");
    commitRange(100, 300, "second", "2026-02-01T10:00:00Z"); // 100..149 rewritten: no change in content, so only 150..299 are new
    writeFileSync(join(skillPath(3), "SKILL.md"), body(3).replace("Body 3.", "Body 3 changed."));
    execFileSync("git", ["add", "-A"], { cwd: store.dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "third"], { cwd: store.dir, env: { ...process.env, GIT_AUTHOR_DATE: "2026-03-01T10:00:00Z", GIT_COMMITTER_DATE: "2026-03-01T10:00:00Z" } });
    await lib.rules.write("rules.md", "Ask first.\n", personActor(A), { why: "rules" });

    // A git on the PATH that counts its calls.
    const bin = mkdtempSync(join(tmpdir(), "git-count-"));
    const counter = join(bin, "calls");
    const real = execFileSync("which", ["git"]).toString().trim();
    writeFileSync(counter, "");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> '${counter}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    let res;
    try {
      res = await call("GET", `/v1/maintenance/people/${A}/texts`);
    } finally {
      process.env.PATH = oldPath;
    }
    const calls = readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
    rmSync(bin, { recursive: true, force: true });
    assert.equal(res.status, 200);
    assert.equal(res.json.skills.length, 300);
    assert.ok(calls <= 6, `git ran ${calls} times for 300 skills`);
    const listed = new Map((await lib.list()).map((row) => [row.name, row.updatedAt]));
    for (const skill of res.json.skills) assert.equal(skill.updatedAt, listed.get(skill.name), skill.name);
    assert.equal(res.json.skills.find((s) => s.name === "skill-3").updatedAt, "2026-03-01T10:00:00Z");
    assert.equal(res.json.skills.find((s) => s.name === "skill-200").updatedAt, "2026-02-01T10:00:00Z");
    assert.equal(res.json.skills.find((s) => s.name === "skill-3").body, "Body 3 changed.");
  });
});
