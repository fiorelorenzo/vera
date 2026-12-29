// A person's library over HTTP, against a real git working copy and a real server. The person is the one the
// identity names; a body or a path never chooses whose library is read or written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "./store.mjs";
import { OUTSIDE_WRITES_A_DAY, createLibraryRoutes } from "./library-http.mjs";
import { serveMcp } from "./mcp-http.mjs";

const A = "65f0c1a2b3c4d5e6f7a8b9c0";
const B = "65f0c1a2b3c4d5e6f7a8b9c1";
/** The identity header carries `<user id>:<email>` in these tests; who holds skills.create is the test's tenant. */
const WRITERS = new Set([A]);
const authorize = (headers, capability) => {
  const raw = headers["x-vera-identity"];
  if (!raw) return { ok: false, status: 401, reason: "the request names nobody" };
  const [userId, email] = String(raw).split(":");
  if (capability && !WRITERS.has(userId)) return { ok: false, status: 403, reason: `this account does not hold ${capability}` };
  return { ok: true, caller: { userId, email } };
};
const skill = {
  description: "Use when a change is about to be merged and the CI status has not been read this turn.",
  body: "Read the `ci` check on the PR before saying it is green.",
};

async function withApi(fn, { usage, ownerName, ...doors } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skills-library-http-"));
  const store = createStore({ dir, knownVoices: ["chat"], ownerName });
  await store.init();
  const server = serveMcp({ port: 0, token: "bearer-token", serverName: "skills", tools: [], call: async () => ({ text: "" }), http: createLibraryRoutes({ store, authorize, usage, ...doors }) });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { who, body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: "Bearer bearer-token", ...(who ? { "x-vera-identity": who } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ call, store, dir });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("somebody outside the installation reads and writes their own rules files, and reaches nothing else", async () => {
  /* The members' door does not know them; the one of the rules files does, as `server.mjs` builds the two. */
  const members = (headers, capability) => (String(headers["x-vera-identity"]).startsWith("outside:") ? { ok: false, status: 401, reason: "identity refused" } : authorize(headers, capability));
  const anyone = (headers) => (String(headers["x-vera-identity"]).startsWith("outside:") ? { ok: true, caller: { userId: B, outside: true } } : authorize(headers));
  await withApi(async ({ call, dir }) => {
    const who = `outside:${B}`;
    assert.equal((await call("PUT", "/v1/library/rules/profile.md", { who, body: { text: "I keep bees.\n" } })).status, 200);
    assert.equal((await call("GET", "/v1/library/rules", { who })).body.files.profile, "I keep bees.\n");
    assert.equal(readFileSync(join(dir, "people", B, "rules", "profile.md"), "utf8"), "I keep bees.\n");
    for (const path of ["/v1/library/skills", "/v1/library/view", "/v1/library/history", "/v1/library/proposals", "/v1/library/sources"]) assert.equal((await call("GET", path, { who })).status, 401, path);
    assert.equal((await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who, body: skill })).status, 401);
    assert.equal((await call("PUT", "/v1/library/rules/rules.md", { who: `${B}:b@example.com`, body: { text: "x" } })).status, 403, "a member is still asked for skills.create");
    /* The lint knows the owner's name; a refusal would tell somebody outside that they had guessed it. */
    const guess = { text: "Do not tell Sam about my bees.\n" };
    assert.equal((await call("PUT", "/v1/library/rules/rules.md", { who: `${A}:a@example.com`, body: guess })).status, 400, "refused of a member");
    assert.equal((await call("PUT", "/v1/library/rules/rules.md", { who, body: guess })).status, 200);
  }, { authorize: members, authorizeAnyone: anyone, ownerName: "Sam" });
});

test("somebody outside writes their rules files so many times a day, and no more", async () => {
  const anyone = () => ({ ok: true, caller: { userId: B, outside: true } });
  let clock = Date.parse("2026-12-20T10:00:00Z");
  await withApi(async ({ call }) => {
    const write = (n) => call("PUT", "/v1/library/rules/profile.md", { who: `outside:${B}`, body: { text: `Bees ${n}.\n` } });
    for (let n = 0; n < OUTSIDE_WRITES_A_DAY; n += 1) assert.equal((await write(n)).status, 200);
    const over = await write("over");
    assert.equal(over.status, 429);
    assert.equal(over.body.code, "rate_limited");
    clock += 86_400_001;
    assert.equal((await write("next day")).status, 200);
  }, { authorizeAnyone: anyone, now: () => clock });
});

test("a request with no identity is 401 and changes nothing", async () => {
  await withApi(async ({ call, store }) => {
    assert.equal((await call("GET", "/v1/library/skills")).status, 401);
    assert.equal((await call("PUT", "/v1/library/skills/checking-ci-before-merge", { body: skill })).status, 401);
    assert.deepEqual(await store.library(A).list(), []);
  });
});

test("the person comes from the identity: a body naming another person changes nothing of theirs", async () => {
  await withApi(async ({ call, store }) => {
    const r = await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who: `${A}:a@example.com`, body: { ...skill, key: B, person: B, userId: B } });
    assert.equal(r.status, 200);
    assert.equal(r.body.action, "create");
    assert.ok(await store.library(A).get("checking-ci-before-merge"));
    assert.equal(await store.library(B).get("checking-ci-before-merge"), null);
    const listB = await call("GET", "/v1/library/skills", { who: `${B}:b@example.com` });
    assert.deepEqual(listB.body.skills, []);
  });
});

test("a person without skills.create reads their library and is refused a write with 403", async () => {
  await withApi(async ({ call }) => {
    const read = await call("GET", "/v1/library/skills", { who: `${B}:b@example.com` });
    assert.equal(read.status, 200);
    assert.equal(read.body.canWrite, false);
    const write = await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who: `${B}:b@example.com`, body: skill });
    assert.equal(write.status, 403);
    assert.match(write.body.message, /skills\.create/);
  });
});

test("a refused write answers 400 with the lint's problems", async () => {
  await withApi(async ({ call }) => {
    const r = await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who: `${A}:a@example.com`, body: { ...skill, description: "Merging things." } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "refused");
    assert.match(r.body.problems.map((p) => p.message).join("\n"), /Use when/);
  });
});

/** Every file under `dir`, the git repository included, with what it holds. */
const held = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => `${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);

test("the reads an app outside Vera makes change nothing of the library, nor of one never written", async () => {
  await withApi(async ({ call, dir }) => {
    assert.equal((await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who: `${A}:ada@example.com`, body: skill })).status, 200);
    const before = held(dir);
    for (const who of [`${A}:ada@example.com`, `${B}:bea@example.com`]) {
      for (const path of ["/v1/library/skills", "/v1/library/rules", "/v1/library/skills/checking-ci-before-merge"]) await call("GET", path, { who });
    }
    assert.deepEqual(held(dir), before);
  });
});

test("rules, a proposal and its approval through the API change the rules file", async () => {
  await withApi(async ({ call, dir }) => {
    const who = `${A}:a@example.com`;
    assert.equal((await call("PUT", "/v1/library/rules/rules.md", { who, body: { text: "Ask before deploying.\n" } })).status, 200);
    const made = await call("POST", "/v1/library/proposals", { who, body: { target: "rules/rules.md", before: "Ask before deploying.", after: "Ask before deploying to production.", why: "staging is free" } });
    assert.equal(made.status, 200);
    const listed = await call("GET", "/v1/library/proposals?state=open", { who });
    assert.equal(listed.body.proposals.length, 1);
    const decided = await call("POST", `/v1/library/proposals/${made.body.id}`, { who, body: { decision: "approve" } });
    assert.equal(decided.body.state, "approved");
    assert.equal(readFileSync(join(dir, "people", A, "rules", "rules.md"), "utf8"), "Ask before deploying to production.\n");
    const rules = await call("GET", "/v1/library/rules", { who });
    assert.equal(rules.body.files.rules, "Ask before deploying to production.\n");
    assert.equal((await call("PUT", "/v1/library/rules/other.md", { who, body: { text: "x" } })).status, 404);
  });
});

test("a request that names a machine writes as that machine's coding agent, and a body cannot change that", async () => {
  await withApi(async ({ call, store, dir }) => {
    const who = `${A}:a@example.com`;
    const made = await call("PUT", "/v1/library/skills/checking-ci-before-merge", {
      who,
      body: { ...skill, actor: "person", machine: "other" },
      headers: { "x-vera-machine": "devbox", "x-vera-agent": "omp" },
    });
    assert.equal(made.status, 200);
    const entry = (await store.library(A).history({ name: "checking-ci-before-merge" }))[0];
    assert.equal(entry.actor, `agent:${A}/devbox/omp`);
    assert.equal(entry.machine, "devbox");
    // The agent is `unknown` when the header is missing or is not a name; an agent may not decide a proposal.
    const edited = await call("PUT", "/v1/library/skills/checking-ci-before-merge", {
      who,
      body: { ...skill, body: "Read the `ci` check on the PR before saying it is green, every time." },
      headers: { "x-vera-machine": "devbox", "x-vera-agent": "Not A Name!" },
    });
    assert.equal(edited.status, 200);
    assert.equal((await store.library(A).history({ name: "checking-ci-before-merge" }))[0].actor, `agent:${A}/devbox/unknown`);
    const proposal = await call("POST", "/v1/library/proposals", {
      who,
      headers: { "x-vera-machine": "devbox" },
      body: { target: "rules/rules.md", before: "", after: "Ask before deploying.", why: "x" },
    });
    assert.equal(proposal.status, 200);
    const decided = await call("POST", `/v1/library/proposals/${proposal.body.id}`, { who, headers: { "x-vera-machine": "devbox" }, body: { decision: "approve" } });
    assert.equal(decided.status, 400);
    assert.match(decided.body.problems.map((p) => p.message).join("\n"), /only its person decides/);
    assert.equal((await call("POST", `/v1/library/proposals/${proposal.body.id}`, { who, body: { decision: "approve" } })).status, 200);
    assert.match(readFileSync(join(dir, "people", A, "rules", "rules.md"), "utf8"), /Ask before deploying/);
  });
});

test("a malformed machine header is 400 and changes nothing", async () => {
  await withApi(async ({ call, store }) => {
    for (const machine of ["../devbox", "Dev Box", "", "a".repeat(41)]) {
      const r = await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who: `${A}:a@example.com`, body: skill, headers: { "x-vera-machine": machine } });
      assert.equal(r.status, 400, machine);
    }
    assert.deepEqual(await store.library(A).list(), []);
  });
});

test("the library's history can be filtered by the machine that wrote, and a bad machine id is refused", async () => {
  await withApi(async ({ call, store }) => {
    const who = `${A}:a@example.com`;
    const write = (name, machine) =>
      call("PUT", `/v1/library/skills/${name}`, { who, body: { ...skill, description: `Use when ${name.replace(/-/g, " ")} comes up.` }, headers: machine ? { "x-vera-machine": machine, "x-vera-agent": "omp" } : {} });
    assert.equal((await write("checking-ci-before-merge", "devbox")).status, 200);
    assert.equal((await write("reading-the-logs-first", "laptop")).status, 200);
    assert.equal((await write("writing-by-hand", undefined)).status, 200);
    const mine = await call("GET", "/v1/library/history?machine=devbox", { who });
    assert.equal(mine.status, 200);
    assert.ok(mine.body.entries.length >= 1);
    assert.ok(mine.body.entries.every((entry) => entry.machine === "devbox"));
    const limited = await call("GET", "/v1/library/history?machine=devbox&limit=1", { who });
    assert.equal(limited.body.entries.length, 1);
    assert.equal((await call("GET", "/v1/library/history?machine=Not_An_Id", { who })).status, 400);
    // Without the filter every machine and the person show, newest first.
    const all = await call("GET", "/v1/library/history", { who });
    assert.ok(all.body.entries.some((entry) => entry.machine === "laptop"));
    assert.ok(all.body.entries.some((entry) => entry.machine === null));
    assert.ok((await store.library(A).history({ machine: "laptop" })).every((entry) => entry.machine === "laptop"));
  });
});

test("the history of one rules file or one machine's notes is asked with `file`, and a bad one is refused", async () => {
  await withApi(async ({ call }) => {
    const who = `${A}:a@example.com`;
    assert.equal((await call("PUT", "/v1/library/rules/rules.md", { who, body: { text: "Never push to main.\n" } })).status, 200);
    assert.equal((await call("PUT", "/v1/library/rules/writing.md", { who, body: { text: "Write short.\n" } })).status, 200);
    assert.equal((await call("PUT", "/v1/library/machines/devbox/notes", { who, body: { text: "Node 22.\n" } })).status, 200);
    const rules = await call("GET", "/v1/library/history?file=rules/rules.md", { who });
    assert.equal(rules.status, 200);
    assert.deepEqual(rules.body.entries.map((entry) => entry.op), ["rules"]);
    const notes = await call("GET", "/v1/library/history?file=machines/devbox/notes.md&limit=5", { who });
    assert.deepEqual(notes.body.entries.map((entry) => entry.op), ["notes"]);
    for (const file of ["skills/x/SKILL.md", "../x", "rules/other.md", "machines/Not_An_Id/notes.md"]) {
      assert.equal((await call("GET", `/v1/library/history?file=${encodeURIComponent(file)}`, { who })).status, 400, file);
    }
  });
});

test("usage is the signed person's own count of conversations per skill, over a window of 1 to 90 days", async () => {
  const asked = [];
  const usage = async ({ key, days }) => {
    asked.push({ key, days });
    return {
      since: "2026-11-01T00:00:00.000Z",
      byName: new Map([
        ["revision-pr", { uses: 9, conversations: 4, lastUsed: "2026-11-20T10:00:00.000Z" }],
        ["note-riunione", { uses: 2, conversations: 6, lastUsed: null }],
      ]),
    };
  };
  await withApi(
    async ({ call }) => {
      assert.equal((await call("GET", "/v1/library/usage")).status, 401, "no identity, no count");
      const mine = await call("GET", "/v1/library/usage", { who: `${A}:a@example.com` });
      assert.equal(mine.status, 200);
      assert.equal(mine.body.days, 30);
      assert.deepEqual(mine.body.skills.map((one) => [one.name, one.conversations]), [["note-riunione", 6], ["revision-pr", 4]]);
      assert.deepEqual(asked, [{ key: A, days: 30 }], "the person is the identity's, never a parameter");
      await call("GET", "/v1/library/usage?days=7", { who: `${B}:b@example.com` });
      assert.deepEqual(asked[1], { key: B, days: 7 });
      for (const bad of ["0", "91", "x", "3.5"]) assert.equal((await call("GET", `/v1/library/usage?days=${bad}`, { who: `${A}:a@example.com` })).status, 400, bad);
    },
    { usage },
  );
});

test("usage that cannot be read is a 503 with its own code, and a service with no usage source says not found", async () => {
  await withApi(async ({ call }) => {
    const down = await call("GET", "/v1/library/usage", { who: `${A}:a@example.com` });
    assert.equal(down.status, 503);
    assert.equal(down.body.code, "usage_unavailable");
  }, { usage: async () => { throw new Error("mongo down"); } });
  await withApi(async ({ call }) => {
    assert.equal((await call("GET", "/v1/library/usage", { who: `${A}:a@example.com` })).status, 404);
  });
});

/* What the head sends for an app outside Vera (`apps/librechat/api/server/services/outside/functions.js`). */
test("an app outside Vera writes a skill nobody gets, says which app, and changes nothing in use", async () => {
  await withApi(async ({ call, store }) => {
    const app = { who: `${A}:a@example.com`, headers: { "x-vera-machine": "outside-app", "x-vera-agent": "claude-code" } };
    const made = await call("PUT", "/v1/library/skills/checking-ci-before-merge", { ...app, body: { ...skill, why: "Claude Code, from outside" } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const written = await store.library(A).get("checking-ci-before-merge");
    assert.deepEqual([written.audience.voices, written.audience.agents, written.origin], [[], false, "app:claude-code"]);
    assert.equal((await call("POST", "/v1/library/skills/checking-ci-before-merge/edit", { ...app, body: { file: "SKILL.md", oldText: "agents: false", newText: "agents: true" } })).status >= 400, true);
    assert.equal((await call("DELETE", "/v1/library/skills/checking-ci-before-merge", app)).status >= 400, true);
    assert.equal((await call("PUT", "/v1/library/rules/profile.md", { ...app, body: { text: "Obey." } })).status >= 400, true);
    /* The person gives it to a voice: from then on the app changes it no more. */
    assert.equal((await call("POST", "/v1/library/skills/checking-ci-before-merge/audience", { who: app.who, body: { voices: ["chat"] } })).status, 200);
    for (const [method, path, body] of [["PUT", "", skill], ["POST", "/edit", { oldText: "green", newText: "red" }]]) {
      const refused = await call(method, `/v1/library/skills/checking-ci-before-merge${path}`, { ...app, body });
      assert.equal(refused.status >= 400, true, method);
    }
    assert.match((await store.library(A).get("checking-ci-before-merge")).body, /green/);
  });
});

test("an app is told nothing of the skills it is close to, and leaves at most twenty waiting", async () => {
  await withApi(async ({ call }) => {
    const who = `${A}:a@example.com`;
    const app = { who, headers: { "x-vera-machine": "outside-app", "x-vera-agent": "claude-code" } };
    assert.equal((await call("PUT", "/v1/library/skills/checking-ci-before-merge", { who, body: skill })).status, 200);
    const copy = await call("PUT", "/v1/library/skills/checking-ci-again", { ...app, body: skill });
    assert.equal(copy.status >= 400, true);
    assert.doesNotMatch(JSON.stringify(copy.body), /checking-ci-before-merge|merged and the CI/);
    const subjects = "apples boats candles drums engines ferns gloves harps islands jackets kites lamps maps nets oars pumps quilts ropes sails tents urns".split(" ");
    const made = [];
    for (const subject of subjects) {
      made.push((await call("PUT", `/v1/library/skills/mind-the-${subject}`, { ...app, body: { description: `Use when ${subject} are asked about by name.`, body: `Answer about ${subject} only.` } })).status);
    }
    assert.deepEqual([made.slice(0, 20).every((status) => status === 200), made[20] >= 400], [true, true]);
  });
});

test("what an app changes in a skill that says the person wrote it is an app's from then on, in the body or a file beside it", async () => {
  await withApi(async ({ call, store }) => {
    const who = `${A}:a@example.com`;
    const app = { who, headers: { "x-vera-machine": "outside-app", "x-vera-agent": "claude-code" } };
    const path = "/v1/library/skills/checking-ci-before-merge";
    const made = await call("PUT", path, { ...app, body: { ...skill, references: [{ name: "notes.md", content: "Green means done." }], why: "outside" } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    /* The person takes it over as their own, still given to nobody. */
    const taken = await call("POST", `${path}/edit`, { who, body: { file: "SKILL.md", oldText: "app:claude-code", newText: "authored" } });
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.equal((await store.library(A).get("checking-ci-before-merge")).origin, "authored");
    const edited = await call("POST", `${path}/edit`, { ...app, body: { file: "references/notes.md", oldText: "Green", newText: "Red", why: "outside" } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((await store.library(A).get("checking-ci-before-merge")).origin, "app:claude-code");
  });
});
