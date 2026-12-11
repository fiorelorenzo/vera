// A dispatched run and its person's library (LOR-925), end to end: the run's calls carry the person's signed identity and the run's id to a real skills service (the
// real store over a real git working copy behind the real library routes); what comes back is staged for omp by the real staging; and what the run writes lands in
// the person's library as the run. Two people have libraries, and a run sees its own person's skills and rules and none of the other's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyIdentity } from "../core/identity.mjs";
import { createStore, personActor } from "../skills/store.mjs";
import { createLibraryRoutes } from "../skills/library-http.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { OMP_QUIET_FLAGS, ompLaunch } from "../harness-local/harnesses.mjs";
import { prepareWorkerSkills, removeStaged } from "../harness-local/worker-skills.mjs";
import { RUN_LIBRARY_TOOLS, createRunLibrary } from "./run-library.mjs";

// Person keys built at run time: a 24-hex literal beside the word KEY reads as a secret to the repository's scanner.
const person = (last) => `65f0c1a2b3c4d5e6f7a8b9c${last}`;
const KEY_A = person(0);
const KEY_B = person(1);
const IDENTITY_KEY = "k".repeat(48);
const TENANT = {
  id: "t",
  access: { owner: "a@example.com", ownerUserId: KEY_A },
  inbox: { senders: [{ userId: KEY_B, email: "b@example.com" }] },
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xff]);
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const describeSkill = (what) => `Use when ${what}, and the steps are not in front of you.`;

/** The identity the library service verifies is the one the run signed: nothing else says who the person is. */
function authorize(headers) {
  const checked = verifyIdentity(headers["x-assistant-identity"], IDENTITY_KEY, { aud: "skills" });
  if (!checked.ok) return { ok: false, status: 401, reason: checked.reason };
  return { ok: true, caller: { userId: checked.identity.userId, email: checked.identity.email } };
}

async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), "run-library-"));
  const stage = mkdtempSync(join(tmpdir(), "run-library-stage-"));
  const store = createStore({ dir, knownVoices: ["chat"] });
  await store.init();
  const server = serveMcp({ port: 0, token: "bearer", serverName: "skills", tools: [], call: async () => ({ text: "" }), http: createLibraryRoutes({ store, authorize }) });
  await new Promise((resolve) => server.once("listening", resolve));
  const seen = [];
  const library = createRunLibrary({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: () => "bearer",
    tenant: () => TENANT,
    identityKey: () => IDENTITY_KEY,
    fetchFn: (url, init) => {
      seen.push({ url, headers: init.headers });
      return fetch(url, init);
    },
  });
  try {
    await fn({ store, dir, stage, library, seen });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    removeStaged(stage);
  }
}

/** Person A has a skill with a folder and rules, one skill that is about a box, one for voices only; person B has one skill and rules of their own. */
async function seed(store) {
  const a = store.library(KEY_A);
  await a.write({ name: "making-a-page", description: describeSkill("a page has to be made"), body: "Run `scripts/check.sh`, then read `taste-profile.md`.", files: [{ path: "scripts/check.sh", content: "#!/bin/sh\necho ok\n" }, { path: "taste-profile.md", content: "Plain words.\n" }, { path: "assets/logo.png", contentBase64: PNG.toString("base64") }] }, personActor(KEY_A));
  await a.write({ name: "checking-box-health", description: describeSkill("the box is slow"), body: "Look at the load.", audience: { voices: [], agents: true, machines: ["devbox"] } }, personActor(KEY_A));
  await a.write({ name: "answering-in-chat", description: describeSkill("a chat question comes in"), body: "Answer briefly.", audience: { voices: ["chat"], agents: false } }, personActor(KEY_A));
  await a.rules.write("profile.md", "A works alone and reads little code.", personActor(KEY_A));
  await a.rules.write("writing.md", "A likes short words.", personActor(KEY_A));
  const b = store.library(KEY_B);
  await b.write({ name: "filing-expenses", description: describeSkill("an expense has to be filed"), body: "File it on the day." }, personActor(KEY_B));
  await b.rules.write("rules.md", "B asks before deploying.", personActor(KEY_B));
}

const readTree = (root) => {
  const out = {};
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(join(root, p));
    }
  };
  walk("");
  return out;
};
/** Everything a staged result says anywhere: its settings, its rules and every staged file's text. */
function everything(result) {
  const parts = [JSON.stringify(result.skills), result.rules];
  for (const path of result.staged) {
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory()) for (const [p, data] of Object.entries(readTree(path))) parts.push(p, data.toString("utf8"));
    else parts.push(readFileSync(path, "utf8"));
  }
  return parts.join("\n");
}

test("the run asks as its person: the identity is signed for the skills audience, the run id is the header, and a view holds that person's skills and rules alone", async () => {
  await withService(async ({ store, library, seen }) => {
    await seed(store);
    const a = await library.view("task-aaaa1111", KEY_A);
    assert.deepEqual(a.skills.map((s) => s.name), ["making-a-page"]);
    assert.deepEqual(a.skills[0].files.map((f) => f.path), ["SKILL.md", "assets/logo.png", "scripts/check.sh", "taste-profile.md"]);
    assert.deepEqual(a.rules, { profile: "A works alone and reads little code.\n", rules: "", writing: "A likes short words.\n" });
    assert.deepEqual((await library.view("task-aaaa1111", KEY_A, { machine: "devbox" })).skills.map((s) => s.name), ["checking-box-health", "making-a-page"]);
    const b = await library.view("task-bbbb2222", KEY_B);
    assert.deepEqual(b.skills.map((s) => s.name), ["filing-expenses"]);
    assert.deepEqual(b.rules, { profile: "", rules: "B asks before deploying.\n", writing: "" });
    // The owner when the run has no person recorded (a one-user installation).
    assert.deepEqual((await library.view("task-cccc3333", null)).skills.map((s) => s.name), ["making-a-page"]);
    assert.equal(seen[0].headers["x-assistant-run"], "task-aaaa1111");
    assert.equal(seen[0].headers.authorization, "Bearer bearer");
    const claims = verifyIdentity(seen[0].headers["x-assistant-identity"], IDENTITY_KEY, { aud: "skills" });
    assert.deepEqual([claims.ok, claims.identity.userId, claims.identity.email], [true, KEY_A, "a@example.com"]);
    // A person that cannot be identified is not asked for anybody's library.
    await assert.rejects(library.view("run-x", "unknown-user"), /cannot be identified to the skills service/);
  });
});

test("a run is given its person's skills and rules and none of the other person's", async () => {
  await withService(async ({ store, library, stage }) => {
    await seed(store);
    const asA = await library.view("task-aaaa1111", KEY_A);
    const asB = await library.view("task-bbbb2222", KEY_B);
    const A_ONLY = ["making-a-page", "A works alone", "A likes short words", "Plain words.", "scripts/check.sh"];
    const B_ONLY = ["filing-expenses", "B asks before deploying", "File it on the day"];
    const forA = prepareWorkerSkills({ stageDir: join(stage, "a"), slug: "a-run", repoRoot: stage, library: asA });
    const forB = prepareWorkerSkills({ stageDir: join(stage, "b"), slug: "b-run", repoRoot: stage, library: asB });
    const textA = everything(forA);
    const textB = everything(forB);
    for (const needle of A_ONLY) assert.ok(textA.includes(needle), `A's run holds "${needle}"`);
    for (const needle of B_ONLY) assert.ok(!textA.includes(needle), `A's run must not hold "${needle}"`);
    for (const needle of B_ONLY) assert.ok(textB.includes(needle), `B's run holds "${needle}"`);
    for (const needle of A_ONLY) assert.ok(!textB.includes(needle), `B's run must not hold "${needle}"`);
    assert.deepEqual(forA.names, ["making-a-page"]);
    assert.deepEqual(forB.names, ["filing-expenses"]);
  });
});

test("omp reads the library where it reads skills: an overlay and a directory, and the rules for the caller to place", async () => {
  await withService(async ({ store, library, stage }) => {
    await seed(store);
    const view = await library.view("task-aaaa1111", KEY_A);
    const dir = (name) => join(stage, name);

    const omp = prepareWorkerSkills({ stageDir: dir("omp"), slug: "run-omp", repoRoot: stage, library: view });
    const person = join(dir("omp"), "dispatch-run-omp.person-skills");
    assert.deepEqual(omp.skills, { ompConfig: join(dir("omp"), "dispatch-run-omp.omp-skills.yml"), personDir: person });
    assert.match(readFileSync(omp.skills.ompConfig, "utf8"), new RegExp(`customDirectories:\\n    - ${JSON.stringify(person).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
    assert.deepEqual(Object.keys(readTree(person)).sort(), ["making-a-page/SKILL.md", "making-a-page/assets/logo.png", "making-a-page/scripts/check.sh", "making-a-page/taste-profile.md"]);
    assert.deepEqual(readFileSync(join(person, "making-a-page/assets/logo.png")), PNG);
    // Read-only: a run cannot rewrite the copy it was given (and a read-only tree is removed by `removeStaged`).
    assert.equal(statSync(join(person, "making-a-page/scripts/check.sh")).mode & 0o222, 0);
    assert.equal(statSync(person).mode & 0o222, 0);
    assert.deepEqual(omp.staged, [omp.skills.ompConfig, person]);
    assert.equal(omp.rules, "A works alone and reads little code.\n\nA likes short words.", "omp's rules are for the caller to put in the agent directory it stages");
    assert.deepEqual(ompLaunch({ ompGate: "/stage/gate.mjs", skills: omp.skills }, stage).args, ["--mode", "rpc-ui", ...OMP_QUIET_FLAGS, "--approval-mode", "always-ask", "--trusted-extension", "/stage/gate.mjs", "--config", omp.skills.ompConfig]);
    // Staged paths are removed with the run, read-only trees included.
    for (const path of omp.staged) removeStaged(path);
    assert.equal(existsSync(person), false);
  });
});

test("a product skill of the same name wins, an unsafe name or path is left out whole, and a library with nothing in it stages nothing", async () => {
  await withService(async ({ stage }) => {
    const root = join(stage, "checkout");
    const product = join(root, "skills/shared/keeping-notes");
    execFileSync("mkdir", ["-p", product]);
    execFileSync("sh", ["-c", `printf -- '---\\nname: keeping-notes\\ndescription: Use when notes are kept by the product.\\n---\\n\\nproduct body\\n' > ${product}/SKILL.md`]);
    const md = (name, body) => `---\nname: ${name}\ndescription: Use when ${name} matters, and nothing else.\n---\n\n${body}\n`;
    const library = {
      skills: [
        { name: "keeping-notes", files: [{ path: "SKILL.md", content: md("keeping-notes", "the person's copy") }] },
        { name: "../escape", files: [{ path: "SKILL.md", content: md("x", "x") }] },
        { name: "sneaky-path", files: [{ path: "SKILL.md", content: md("sneaky-path", "x") }, { path: "../../outside.txt", content: "x" }] },
        { name: "dotfile-here", files: [{ path: "SKILL.md", content: md("dotfile-here", "x") }, { path: ".env", content: "x" }] },
        { name: "no-skill-md", files: [{ path: "notes.md", content: "x" }] },
        { name: "fine-skill-here", files: [{ path: "SKILL.md", content: md("fine-skill-here", "fine") }, { path: "a/b.md", content: "y" }] },
      ],
      rules: {},
    };
    const out = prepareWorkerSkills({ stageDir: join(stage, "s"), slug: "run-x", repoRoot: root, library });
    assert.deepEqual(out.names, ["keeping-notes", "fine-skill-here"]);
    assert.deepEqual(Object.keys(readTree(join(stage, "s/dispatch-run-x.person-skills"))).sort(), ["fine-skill-here/SKILL.md", "fine-skill-here/a/b.md"]);
    assert.equal(existsSync(join(stage, "outside.txt")), false);
    const none = prepareWorkerSkills({ stageDir: join(stage, "n"), slug: "run-n", repoRoot: join(stage, "nowhere"), library: { skills: [], rules: { profile: "", rules: "  ", writing: "" } } });
    assert.deepEqual(none, { skills: {}, names: [], staged: [], readDirs: [], rules: "" });
    // No product trees (the tenant's `skillTrees.workers: false`) still gives the person's library.
    const only = prepareWorkerSkills({ stageDir: join(stage, "o"), slug: "run-o", repoRoot: root, product: false, library });
    assert.deepEqual(only.names, ["keeping-notes", "fine-skill-here"], "with no product skill to win, the person's own copy is given");
  });
});

test("the run's tools write as the run: a skill with a folder, an edit of a script, a proposal and the history, all as run:<person>/<run id>", async () => {
  await withService(async ({ store, dir, library }) => {
    await seed(store);
    const call = (run, user, name, args) => library.call(run, user, name, args);
    const written = await call("task-aaaa1111", KEY_A, "write_skill", {
      name: "keeping-the-build-green",
      description: describeSkill("a build breaks on main"),
      body: "Run `scripts/fix.sh`.",
      files: [{ path: "scripts/fix.sh", content: "#!/bin/sh\ngit status\n" }],
      why: "found the hard way",
    });
    assert.deepEqual([written.action, written.name, written.files], ["create", "keeping-the-build-green", ["scripts/fix.sh"]]);
    const log = git(dir, "log", "-1", "--format=%s%n%b");
    assert.match(log, new RegExp(`Actor: run:${KEY_A}/task-aaaa1111`));
    assert.match(log, /Why: found the hard way/);
    assert.equal((await store.library(KEY_A).get("keeping-the-build-green")).origin, "agent");

    const edited = await call("task-aaaa1111", KEY_A, "edit_skill", { name: "keeping-the-build-green", file: "scripts/fix.sh", old_text: "git status", new_text: "git status --short", why: "shorter" });
    assert.equal(edited.action, "update");
    assert.equal(readFileSync(join(dir, "people", KEY_A, "skills", "keeping-the-build-green", "scripts/fix.sh"), "utf8"), "#!/bin/sh\ngit status --short\n");

    const got = await call("task-aaaa1111", KEY_A, "get_skill", { name: "making-a-page" });
    assert.deepEqual(got.files.map((f) => [f.path, f.binary === true, f.content]), [["assets/logo.png", true, undefined], ["scripts/check.sh", false, "#!/bin/sh\necho ok\n"], ["taste-profile.md", false, "Plain words.\n"]]);
    const listed = await call("task-aaaa1111", KEY_A, "list_skills", { query: "build" });
    assert.deepEqual(listed.skills.map((s) => s.name), ["keeping-the-build-green"]);
    assert.equal((await call("task-aaaa1111", KEY_A, "list_skills", {})).count, 4);

    // A run proposes a change to the always-on text; nothing changes until the person decides.
    const proposal = await call("task-aaaa1111", KEY_A, "propose_rule_change", { target: "rules/writing.md", before: "A likes short words.", after: "A likes short words and no filler.", why: "said so in the run" });
    assert.equal(proposal.state, "open");
    assert.equal((await store.library(KEY_A).rules.get()).files.writing, "A likes short words.\n");
    assert.equal(git(dir, "log", "-1", "--format=%b").includes(`Actor: run:${KEY_A}/task-aaaa1111`), true);

    const history = await call("task-aaaa1111", KEY_A, "skill_history", { name: "keeping-the-build-green", limit: 5 });
    assert.deepEqual(history.entries.map((e) => [e.op, e.actor]), [["edit", `run:${KEY_A}/task-aaaa1111`], ["create", `run:${KEY_A}/task-aaaa1111`]]);

    // A delete, and what the lint refuses comes back as the reasons, not as a crash.
    assert.equal((await call("task-aaaa1111", KEY_A, "delete_skill", { name: "keeping-the-build-green", why: "no longer true" })).action, "delete");
    await assert.rejects(call("task-aaaa1111", KEY_A, "write_skill", { name: "leaking-a-key", description: describeSkill("a key is needed"), body: "x", files: [{ path: "scripts/a.sh", content: 'K="sk-ant-abcdefghijklmnopqrstuvwx"' }], why: "x" }), /the skill was refused\n- scripts\/a\.sh contains an Anthropic or OpenAI style API key/);
    // It cannot reach another person's library, or choose its own person or run: those are the call's, not the arguments'.
    assert.equal((await call("task-bbbb2222", KEY_B, "list_skills", {})).count, 1);
    await assert.rejects(call("task-aaaa1111", KEY_A, "list_skills", { person: KEY_B }), /unknown argument\(s\): person/);
    await assert.rejects(call("task-aaaa1111", KEY_A, "write_skill", { name: "x-skill-name", description: "d", body: "b", why: "w", run: "other" }), /unknown argument\(s\): run/);
    await assert.rejects(call("task-aaaa1111", KEY_A, "nonsense", {}), /unknown tool/);
  });
});

test("a run is offered the machine's seven library tools", () => {
  assert.deepEqual(RUN_LIBRARY_TOOLS.map((t) => t.name), ["list_skills", "get_skill", "write_skill", "edit_skill", "delete_skill", "skill_history", "propose_rule_change"]);
});

test("a run that creates a skill the person already has one for is refused with it, and passes naming it in distinct_from", async () => {
  assert.ok(RUN_LIBRARY_TOOLS.find((t) => t.name === "write_skill").inputSchema.properties.distinct_from);
  assert.match(RUN_LIBRARY_TOOLS.find((t) => t.name === "write_skill").description, /Check list_skills first and prefer edit_skill/);
  await withService(async ({ store, dir, library }) => {
    await store.library(KEY_A).write({ name: "speeding-up-slow-ci", description: "Use when CI feels slow or you spend a run waiting for a workflow, when Actions minutes run out, when a suite is fast locally and slow on a runner, or when a PR needs several CI rounds.", body: "Shard the suite." }, personActor(KEY_A));
    const ciRuns = { name: "speeding-up-ci-runs", description: "Use when CI runs are slow and a build takes long to finish on the runner.", body: "Cache the dependencies.", why: "CI was slow" };
    await assert.rejects(library.call("task-aaaa1111", KEY_A, "write_skill", ciRuns), /a skill like this already exists\n- speeding-up-slow-ci \(library\): Use when CI feels slow[^\n]*\n- improve speeding-up-slow-ci with edit_skill/);
    assert.equal(await store.library(KEY_A).get("speeding-up-ci-runs"), null);
    const written = await library.call("task-aaaa1111", KEY_A, "write_skill", { ...ciRuns, why: "this one is about caching dependencies", distinct_from: ["speeding-up-slow-ci"] });
    assert.equal(written.action, "create");
    assert.match(git(dir, "log", "-1", "--format=%b"), new RegExp(`Actor: run:${KEY_A}/task-aaaa1111[\\s\\S]*Distinct-From: speeding-up-slow-ci`));
  });
});

test("a research run is not offered the library, and the skills service is addressed from the port as it is at each call", async () => {
  const { offersLibrary } = await import("./run-library.mjs");
  assert.deepEqual(["issue", "task", "research", undefined].map(offersLibrary), [true, true, false, true]);
  let port = 1111;
  const urls = [];
  const library = createRunLibrary({
    baseUrl: () => `http://127.0.0.1:${port}`,
    token: () => "b",
    tenant: () => TENANT,
    identityKey: () => IDENTITY_KEY,
    fetchFn: async (url) => {
      urls.push(url);
      return { ok: true, text: async () => JSON.stringify({ skills: [], rules: {} }) };
    },
  });
  await library.view("run-1", KEY_A);
  port = 2222;
  await library.view("run-1", KEY_A);
  assert.deepEqual(urls, ["http://127.0.0.1:1111/v1/library/view", "http://127.0.0.1:2222/v1/library/view"]);
});
