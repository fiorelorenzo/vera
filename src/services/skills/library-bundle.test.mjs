// What a machine reads (LOR-923): its bundle and the `skills` MCP server, against a real git working copy and a real server. The
// machine is the one the head's relay names; a request cannot ask for another machine's or another person's view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, personActor, teamActor } from "./store.mjs";
import { createLibraryRoutes } from "./library-http.mjs";
import { serveMcp } from "./mcp-http.mjs";

const A = "65f0c1a2b3c4d5e6f7a8b9c0";
const B = "65f0c1a2b3c4d5e6f7a8b9c1";
const ME = `${A}:a@example.com`;
const authorize = (headers, capability) => {
  const raw = headers["x-assistant-identity"];
  if (!raw) return { ok: false, status: 401, reason: "the request names nobody" };
  const [userId, email] = String(raw).split(":");
  if (capability && userId !== A) return { ok: false, status: 403, reason: `this account does not hold ${capability}` };
  return { ok: true, caller: { userId, email } };
};
const description = (what) => `Use when ${what} and the result has not been checked this turn.`;
const ALL = "memory,skills,rules";

function productRoot(root) {
  for (const [tree, name] of [["shared", "using-notes"], ["worker", "opening-things"], ["head", "voice-only"]]) {
    const dir = join(root, "skills", tree, name);
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description(name)}\nmetadata:\n  audience: ${tree}\n---\nBody of ${name}.\n`);
    writeFileSync(join(dir, "references", "more.md"), `More of ${name}.\n`);
  }
}

async function withApi(fn) {
  const dir = mkdtempSync(join(tmpdir(), "skills-bundle-"));
  const repoRoot = mkdtempSync(join(tmpdir(), "skills-product-"));
  productRoot(repoRoot);
  const store = createStore({ dir: join(dir, "wc"), knownVoices: ["chat"] });
  await store.init();
  const server = serveMcp({ port: 0, token: "bearer", serverName: "skills", tools: [], call: async () => ({ text: "" }), http: createLibraryRoutes({ store, authorize, repoRoot }) });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, { who = ME, machine = "desk", receives = ALL, headers = {} } = {}) =>
    fetch(`${base}${path}`, { headers: { authorization: "Bearer bearer", ...(who ? { "x-assistant-identity": who } : {}), ...(machine ? { "x-assistant-machine": machine } : {}), ...(receives ? { "x-assistant-receives": receives } : {}), ...headers } });
  const rpc = async (method, params, { who = ME, machine = "desk", receives = ALL } = {}) => {
    const res = await fetch(`${base}/v1/library/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer bearer", "content-type": "application/json", ...(who ? { "x-assistant-identity": who } : {}), ...(machine ? { "x-assistant-machine": machine } : {}), "x-assistant-receives": receives, "x-assistant-agent": "claude" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  try {
    await fn({ get, rpc, store, dir, repoRoot, base });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

const mine = (store) => store.library(A);
async function seed(store) {
  const lib = mine(store);
  const person = personActor(A);
  const skill = (name, audience) => lib.write({ name, description: description(name), body: `Body of ${name}.`, references: [{ name: "ref.md", content: "A reference." }], audience }, person, { why: "seed" });
  await skill("on-every-machine", { agents: true, machines: null });
  await skill("desk-only", { agents: true, machines: ["desk"] });
  await skill("laptop-only", { agents: true, machines: ["laptop"] });
  await skill("voice-only-note", { agents: false, voices: ["chat"] });
  await store.library(B).write({ name: "someone-elses", description: description("another"), body: "Not for A.", audience: { agents: true, machines: null } }, personActor(B), { why: "seed" });
  await lib.rules.write("rules.md", "Rule one.", person, { why: "seed" });
  await lib.rules.write("profile.md", "Who I am.", person, { why: "seed" });
  await lib.notes.write("desk", "The desk has 16 GB.", person, { why: "seed" });
  await lib.notes.write("laptop", "LAPTOP-SECRET notes.", person, { why: "seed" });
}

test("a machine's bundle holds its skills with every file, the product's shared and worker skills, the rules and its own notes", async () => {
  await withApi(async ({ get, store }) => {
    await seed(store);
    const res = await get("/v1/library/bundle");
    assert.equal(res.status, 200);
    const body = await res.json();
    const names = body.skills.map((s) => s.name).sort();
    assert.deepEqual(names, ["desk-only", "on-every-machine", "opening-things", "using-notes"]);
    const every = body.skills.find((s) => s.name === "on-every-machine");
    assert.equal(every.origin, "authored");
    assert.deepEqual(every.files.map((f) => f.path), ["SKILL.md", "references/ref.md"]);
    assert.match(every.files[0].content, /Body of on-every-machine\./);
    assert.equal(body.skills.find((s) => s.name === "using-notes").origin, "product");
    assert.deepEqual(Object.keys(body.rules).sort(), ["notes", "profile", "rules", "writing"]);
    assert.equal(body.rules.notes.trim(), "The desk has 16 GB.");
    assert.equal(body.rules.rules.trim(), "Rule one.");
    assert.equal(body.machine, "desk");
    assert.deepEqual(body.receives, { memory: true, skills: true, rules: true });
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("LAPTOP-SECRET"), "another machine's notes are never in the bundle");
    assert.ok(!raw.includes("Not for A"), "another person's skills are never in the bundle");
    assert.ok(!raw.includes("voice-only"), "the head's own tree and a skill not for coding agents are not in it");
    assert.match(body.revision, /^[0-9a-f]{12}$/);
    assert.equal(body.library, (await mine(store).history({ limit: 1 }))[0].commit, "the library's head commit, which the client reports as its revision");
  });
});

test("a skill's whole folder is in the bundle as it is on disk: scripts, templates, a loose note, a binary file", async () => {
  await withApi(async ({ get, store, dir }) => {
    await seed(store);
    const folder = join(dir, "wc", "people", A, "skills", "on-every-machine");
    mkdirSync(join(folder, "scripts"), { recursive: true });
    mkdirSync(join(folder, "templates", "deep"), { recursive: true });
    writeFileSync(join(folder, "scripts", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    writeFileSync(join(folder, "notes.md"), "Loose note.\n");
    writeFileSync(join(folder, "templates", "deep", "t.txt"), "Template.\n");
    writeFileSync(join(folder, "logo.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    writeFileSync(join(folder, ".hidden"), "never");
    symlinkSync("/etc/passwd", join(folder, "link"));
    const body = await (await get("/v1/library/bundle")).json();
    const files = body.skills.find((s) => s.name === "on-every-machine").files;
    assert.deepEqual(files.map((f) => f.path), ["SKILL.md", "logo.bin", "notes.md", "references/ref.md", "scripts/run.sh", "templates/deep/t.txt"]);
    assert.equal(files.find((f) => f.path === "scripts/run.sh").content, "#!/bin/sh\necho hi\n");
    assert.equal(files.find((f) => f.path === "notes.md").content, "Loose note.\n");
    const bin = files.find((f) => f.path === "logo.bin");
    assert.equal(bin.content, undefined);
    assert.deepEqual([...Buffer.from(bin.contentBase64, "base64")], [0xff, 0xfe, 0x00, 0x01]);
  });
});

test("a library skill written with scripts/run.sh and a root-level notes.md carries both to the machine, and the bundle holds what the library holds", async () => {
  await withApi(async ({ get, store }) => {
    const lib = mine(store);
    await lib.write(
      {
        name: "ships-files",
        description: description("a skill ships a script"),
        body: "Run scripts/run.sh.",
        files: [
          { path: "scripts/run.sh", content: "#!/bin/sh\necho hi\n" },
          { path: "notes.md", content: "Loose note.\n" },
          { path: "logo.bin", contentBase64: Buffer.from([0xff, 0x00, 0x01]).toString("base64") },
        ],
        audience: { agents: true, machines: null },
      },
      personActor(A),
      { why: "seed" },
    );
    const files = (await (await get("/v1/library/bundle")).json()).skills.find((s) => s.name === "ships-files").files;
    assert.deepEqual(files.map((f) => f.path), ["SKILL.md", "logo.bin", "notes.md", "scripts/run.sh"]);
    assert.equal(files.find((f) => f.path === "scripts/run.sh").content, "#!/bin/sh\necho hi\n");
    assert.equal(files.find((f) => f.path === "notes.md").content, "Loose note.\n");
    // The same files, byte for byte, as the library's own view hands a dispatched run.
    const view = (await lib.view()).skills.find((s) => s.name === "ships-files").files;
    assert.deepEqual(files, view);
  });
});

test("a product skill added later wins over a library skill of the same name, which is left out and reported", async () => {
  await withApi(async ({ get, store, repoRoot }) => {
    await seed(store);
    const dir = join(repoRoot, "skills", "shared", "on-every-machine");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: on-every-machine\ndescription: ${description("the product says so")}\nmetadata:\n  audience: shared\n---\nThe product's own.\n`);
    const body = await (await get("/v1/library/bundle")).json();
    const same = body.skills.filter((s) => s.name === "on-every-machine");
    assert.equal(same.length, 1, "one skill of a name");
    assert.equal(same[0].origin, "product");
    assert.match(same[0].files[0].content, /The product's own\./);
    assert.deepEqual(body.skipped, [{ name: "on-every-machine", origin: "authored", reason: "the product has a skill of that name" }]);
    assert.deepEqual((await (await get("/v1/library/bundle", { machine: "laptop" })).json()).skipped.map((s) => s.name), ["on-every-machine"]);
  });
});

test("the other machine's view has its own notes and its own skills", async () => {
  await withApi(async ({ get, store }) => {
    await seed(store);
    const body = await (await get("/v1/library/bundle", { machine: "laptop" })).json();
    assert.deepEqual(body.skills.map((s) => s.name).sort(), ["laptop-only", "on-every-machine", "opening-things", "using-notes"]);
    assert.match(body.rules.notes, /LAPTOP-SECRET/);
    assert.ok(!JSON.stringify(body).includes("16 GB"));
  });
});

test("the same view answers 304 to its own ETag, and a change anywhere in it gives a new one", async () => {
  await withApi(async ({ get, store }) => {
    await seed(store);
    const first = await get("/v1/library/bundle");
    const etag = first.headers.get("etag");
    await first.arrayBuffer();
    const again = await get("/v1/library/bundle", { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), "");
    // Another machine's notes are not in this view, but the library's head moved: a new answer, the same content revision, the new head.
    const head = (await (await get("/v1/library/bundle")).json());
    await mine(store).notes.write("laptop", "Different.", personActor(A), { why: "x" });
    const moved = await get("/v1/library/bundle", { headers: { "if-none-match": etag } });
    assert.equal(moved.status, 200);
    const movedBody = await moved.json();
    assert.equal(movedBody.revision, head.revision);
    assert.notEqual(movedBody.library, head.library);
    assert.equal(movedBody.library, (await mine(store).history({ limit: 1 }))[0].commit);
    const etag2 = moved.headers.get("etag");
    assert.equal((await get("/v1/library/bundle", { headers: { "if-none-match": etag2 } })).status, 304);
    await mine(store).rules.write("rules.md", "Rule two.", personActor(A), { why: "x" });
    const changed = await get("/v1/library/bundle", { headers: { "if-none-match": etag2 } });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), etag2);
    assert.notEqual((await changed.clone().json()).revision, head.revision);
    await changed.arrayBuffer();
  });
});

test("what the machine was not given is not in its bundle", async () => {
  await withApi(async ({ get, store }) => {
    await seed(store);
    const noRules = await (await get("/v1/library/bundle", { receives: "memory,skills" })).json();
    assert.equal(noRules.rules, null);
    assert.ok(noRules.skills.length > 0);
    const noSkills = await (await get("/v1/library/bundle", { receives: "rules" })).json();
    assert.deepEqual(noSkills.skills, []);
    assert.equal(noSkills.rules.rules.trim(), "Rule one.");
  });
});

test("a bundle needs an identity, a machine and what it receives; a person's own request names no machine", async () => {
  await withApi(async ({ get }) => {
    assert.equal((await get("/v1/library/bundle", { who: null })).status, 401);
    assert.equal((await get("/v1/library/bundle", { machine: null })).status, 400);
    assert.equal((await get("/v1/library/bundle", { machine: "Not A Machine" })).status, 400);
    assert.equal((await get("/v1/library/bundle", { receives: null })).status, 400);
  });
});

test("the MCP server lists its tools and a machine's agent writes a skill that reaches coding agents", async () => {
  await withApi(async ({ rpc, store }) => {
    const init = await rpc("initialize", {});
    assert.equal(init.body.result.serverInfo.name, "skills");
    assert.equal((await rpc("notifications/initialized", {})).status, 202);
    const tools = (await rpc("tools/list", {})).body.result.tools.map((t) => t.name);
    assert.deepEqual(tools, ["list_skills", "get_skill", "write_skill", "edit_skill", "delete_skill", "skill_history", "propose_rule_change"]);
    const written = await rpc("tools/call", { name: "write_skill", arguments: { name: "from-the-agent", description: description("an agent learned this"), body: "Do the thing.", why: "learned it" } });
    assert.equal(written.body.result.isError, false);
    const stored = await mine(store).get("from-the-agent");
    assert.deepEqual([stored.origin, stored.audience.agents, stored.audience.machines, stored.audience.voices], ["agent", true, null, []]);
    const history = await mine(store).history({ name: "from-the-agent" });
    assert.match(history[0].actor, /^agent:/);
    assert.equal(history[0].machine, "desk");
    const listed = await rpc("tools/call", { name: "list_skills", arguments: {} });
    assert.match(listed.body.result.content[0].text, /from-the-agent/);
    const got = await rpc("tools/call", { name: "get_skill", arguments: { name: "from-the-agent" } });
    assert.match(got.body.result.content[0].text, /Do the thing\./);
    const edited = await rpc("tools/call", { name: "edit_skill", arguments: { name: "from-the-agent", old_text: "Do the thing.", new_text: "Do the other thing.", why: "fix" } });
    assert.equal(edited.body.result.isError, false);
    assert.match((await mine(store).get("from-the-agent")).body, /other thing/);
    const hist = await rpc("tools/call", { name: "skill_history", arguments: { name: "from-the-agent" } });
    assert.match(hist.body.result.content[0].text, /agent:/);
    const removed = await rpc("tools/call", { name: "delete_skill", arguments: { name: "from-the-agent", why: "wrong" } });
    assert.equal(removed.body.result.isError, false);
    assert.equal(await mine(store).get("from-the-agent"), null);
  });
});

test("a refused write answers with the lint's reasons, and an agent cannot choose voices", async () => {
  await withApi(async ({ rpc }) => {
    const refused = await rpc("tools/call", { name: "write_skill", arguments: { name: "bad-one", description: "Merging things.", body: "x", why: "w" } });
    assert.equal(refused.body.result.isError, true);
    assert.match(refused.body.result.content[0].text, /Use when/);
    const unknown = await rpc("tools/call", { name: "nope", arguments: {} });
    assert.equal(unknown.body.result.isError, true);
  });
});

test("an agent proposes a change to the always-on text and cannot make it", async () => {
  await withApi(async ({ rpc, store }) => {
    await mine(store).rules.write("rules.md", "Rule one.", personActor(A), { why: "seed" });
    const proposed = await rpc("tools/call", { name: "propose_rule_change", arguments: { target: "rules/rules.md", before: "Rule one.", after: "Rule one, sharper.", why: "it was vague" } });
    assert.equal(proposed.body.result.isError, false);
    assert.match(proposed.body.result.content[0].text, /Proposal [0-9a-f]{12} is open/);
    const open = await mine(store).proposals.list({ state: "open" });
    assert.equal(open.length, 1);
    assert.match(open[0].by, /^agent:/);
    assert.equal((await mine(store).rules.get()).files.rules.trim(), "Rule one.");
  });
});

test("the MCP server serves only a machine's agent and only what the machine was given", async () => {
  await withApi(async ({ rpc, store }) => {
    const call = (arguments_, options) => rpc("tools/call", { name: "write_skill", arguments: arguments_ }, options);
    const ok = { name: "not-given", description: description("x"), body: "y", why: "w" };
    const noSkills = await call(ok, { receives: "memory,rules" });
    assert.equal(noSkills.body.result.isError, true);
    assert.match(noSkills.body.result.content[0].text, /not given skills/);
    const person = await rpc("tools/call", { name: "write_skill", arguments: ok }, { machine: null });
    assert.equal(person.body.result.isError, true);
    assert.equal(await mine(store).get("not-given"), null);
    const noRules = await rpc("tools/call", { name: "propose_rule_change", arguments: { target: "rules/rules.md", after: "x", why: "w" } }, { receives: "skills" });
    assert.equal(noRules.body.result.isError, true);
    const nobody = await rpc("tools/call", { name: "list_skills", arguments: {} }, { who: "" });
    assert.equal(nobody.body.result.isError, true);
  });
});

test("a machine proposes changes to its own notes and the rules, never another machine's notes", async () => {
  await withApi(async ({ rpc, store, base }) => {
    await mine(store).notes.write("laptop", "Laptop notes.", personActor(A), { why: "seed" });
    await mine(store).notes.write("desk", "Desk notes.", personActor(A), { why: "seed" });
    const propose = (target, before) => rpc("tools/call", { name: "propose_rule_change", arguments: { target, before, after: "Changed.", why: "w" } });
    const other = await propose("machines/laptop/notes.md", "Laptop notes.");
    assert.equal(other.body.result.isError, true);
    assert.match(other.body.result.content[0].text, /own notes/);
    assert.equal((await mine(store).proposals.list({ state: "open" })).length, 0);
    const own = await propose("machines/desk/notes.md", "Desk notes.");
    assert.equal(own.body.result.isError, false);
    // The HTTP route the relay also allows holds the same line.
    const direct = await fetch(`${base}/v1/library/proposals`, {
      method: "POST",
      headers: { authorization: "Bearer bearer", "content-type": "application/json", "x-assistant-identity": ME, "x-assistant-machine": "desk", "x-assistant-receives": ALL },
      body: JSON.stringify({ target: "machines/laptop/notes.md", before: "Laptop notes.", after: "X.", why: "w" }),
    });
    assert.equal(direct.status, 400);
    assert.match((await direct.json()).message, /scope not allowed/);
    assert.equal((await mine(store).proposals.list({ state: "open" })).length, 1);
  });
});

test("a team skill marked for coding agents is in the bundle as `team`, one that is not is not, and a team skill beats a library skill of its name", async () => {
  await withApi(async ({ get, store }) => {
    await seed(store);
    await store.teamWrite({ name: "team-for-agents", description: description("the team says so"), body: "For agents too.", agents: true }, teamActor("admin@example.com"), { why: "x" });
    await store.teamWrite({ name: "team-for-voices", description: description("only voices"), body: "Voices only." }, teamActor("admin@example.com"), { why: "x" });
    const body = await (await get("/v1/library/bundle")).json();
    const team = body.skills.filter((s) => s.origin === "team");
    assert.deepEqual(team.map((s) => s.name), ["team-for-agents"]);
    assert.match(team[0].files[0].content, /agents: true/);
    assert.ok(!body.skills.some((s) => s.name === "team-for-voices"));
    // Not for a machine that does not receive skills.
    assert.deepEqual((await (await get("/v1/library/bundle", { receives: "rules" })).json()).skills, []);
    // The same name in the library (written before the team skill existed) loses to it and is reported.
    await store.library(A).write({ name: "team-late", description: description("late"), body: "Mine.", audience: { agents: true, machines: null } }, personActor(A), { why: "x" });
    await store.teamWrite({ name: "team-late", description: description("the team"), body: "Theirs.", agents: true }, teamActor("admin@example.com"), { why: "x" });
    const again = await (await get("/v1/library/bundle")).json();
    assert.deepEqual(again.skills.filter((s) => s.name === "team-late").map((s) => s.origin), ["team"]);
    assert.deepEqual(again.skipped, [{ name: "team-late", origin: "authored", reason: "the team has a skill of that name" }]);
  });
});

test("a machine's agent that creates a skill the person already has one for is refused with it, and passes naming it in distinct_from", async () => {
  await withApi(async ({ rpc, store }) => {
    await mine(store).write({ name: "speeding-up-slow-ci", description: "Use when CI feels slow or you spend a run waiting for a workflow, when Actions minutes run out, when a suite is fast locally and slow on a runner, or when a PR needs several CI rounds.", body: "Shard the suite." }, personActor(A), { why: "seed" });
    const write = (arguments_) => rpc("tools/call", { name: "write_skill", arguments: arguments_ });
    const ciRuns = { name: "speeding-up-ci-runs", description: "Use when CI runs are slow and a build takes long to finish on the runner.", body: "Cache the dependencies.", why: "CI was slow" };
    const refused = await write(ciRuns);
    assert.equal(refused.body.result.isError, true);
    assert.match(refused.body.result.content[0].text, /speeding-up-slow-ci \(library\): Use when CI feels slow/);
    assert.match(refused.body.result.content[0].text, /improve speeding-up-slow-ci with edit_skill[^\n]*\n- if "speeding-up-ci-runs" really is a different subject, write it again with distinct_from/);
    assert.equal(await mine(store).get("speeding-up-ci-runs"), null);
    const dns = await write({ name: "checking-dns-records", description: "Use when a domain stops resolving or a record has to be added, to look up the nameservers.", body: "Ask each nameserver.", why: "w" });
    assert.equal(dns.body.result.isError, false);
    const passed = await write({ ...ciRuns, why: "this one is about caching dependencies", distinct_from: ["speeding-up-slow-ci"] });
    assert.equal(passed.body.result.isError, false);
    assert.equal((await mine(store).get("speeding-up-ci-runs")).origin, "agent");
    const tools = (await rpc("tools/list", {})).body.result.tools;
    const tool = tools.find((t) => t.name === "write_skill");
    assert.ok(tool.inputSchema.properties.distinct_from);
    assert.match(tool.description, /Check list_skills first and prefer edit_skill/);
  });
});
