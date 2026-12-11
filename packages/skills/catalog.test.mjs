// LOR-727: the catalog an administrator reads: every skill with where it comes from and who reads it, and the personal skills as
// two numbers. Real trees, a real git store and a real HTTP server, since "who sees what" is what a mock would hide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, personActor, teamActor } from "./store.mjs";
import { createTeamRoutes } from "./team-http.mjs";
import { buildCatalog, personalCounts } from "./catalog.mjs";
import { serveMcp } from "./mcp-http.mjs";
import { workerSkills } from "../harness-local/worker-skills.mjs";

const ADMIN = teamActor("admin@example.com");
const desc = (what) => `Use when ${what} and nobody has said how yet.`;

function product(root, tree, name, voices) {
  const dir = join(root, "skills", tree, name);
  mkdirSync(dir, { recursive: true });
  const meta = `metadata:\n  audience: ${tree}\n${voices ? `  voices: [${voices.join(", ")}]\n` : ""}`;
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc(name)}\n${meta}---\n\nbody\n`);
}

const tenant = (extra = {}) => ({
  voices: [{ id: "chat", label: "Vera" }, { id: "acme", label: "Acme" }],
  skillTrees: { head: true, workers: true },
  ...extra,
});

/** A mongo whose `skills` collection holds these personal skills; the answer carries authors, never names. */
const mongoWith = (docs) => ({
  db: async () => ({
    collection: (name) => ({
      aggregate: () => ({
        toArray: async () => {
          assert.equal(name, "skills");
          const byAuthor = new Map();
          for (const d of docs.filter((x) => x.source !== "deployment")) byAuthor.set(d.author, (byAuthor.get(d.author) ?? 0) + 1);
          return [...byAuthor].map(([_id, skills]) => ({ _id, skills }));
        },
      }),
    }),
  }),
});

async function withWorld(fn) {
  const root = mkdtempSync(join(tmpdir(), "skills-catalog-"));
  try {
    product(root, "shared", "using-memory");
    product(root, "head", "asking-in-chat");
    product(root, "head", "narrow-one", ["acme"]);
    product(root, "worker", "opening-changes");
    const store = createStore({ dir: join(root, "repo"), knownVoices: ["chat", "acme"], reservedNames: () => [] });
    await store.init();
    await store.teamWrite({ name: "weekly-report", description: desc("the weekly report is due"), body: "Gather the numbers." }, ADMIN);
    const library = (key, name) => store.library(key).write({ name, description: desc(`${name} applies`), body: "Do it.", audience: { voices: ["chat"], agents: false } }, personActor(key));
    await library("ab12cd", "own-habit");
    await library("ef34gh", "other-habit");
    await fn({ root, store });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const byName = (catalog) => Object.fromEntries(catalog.skills.map((s) => [s.name, s]));

test("a skill's readers follow its origin and tree: shared reaches both, head the voices, worker the agents, team only voices", async () => {
  await withWorld(async ({ root, store }) => {
    const rows = byName(await buildCatalog({ tenant: tenant(), store, repoRoot: root }));
    assert.deepEqual([rows["using-memory"].origin, rows["using-memory"].group, rows["using-memory"].voices, rows["using-memory"].agents], ["product", "shared", true, true]);
    assert.deepEqual([rows["asking-in-chat"].voices, rows["asking-in-chat"].agents], [true, false]);
    assert.deepEqual([rows["opening-changes"].voices, rows["opening-changes"].agents], [false, true]);
    assert.deepEqual([rows["weekly-report"].origin, rows["weekly-report"].voices, rows["weekly-report"].agents], ["team", true, false]);
  });
});

test("a person's library skills are counted, never listed: the catalog lists only the product's and the team's skills", async () => {
  await withWorld(async ({ root, store }) => {
    const catalog = await buildCatalog({ tenant: tenant(), store, repoRoot: root });
    assert.deepEqual(catalog.libraries, { people: 2, skills: 2 });
    assert.deepEqual(new Set(catalog.skills.map((s) => s.origin)), new Set(["product", "team"]));
    const names = catalog.skills.map((s) => s.name);
    for (const hidden of ["own-habit", "other-habit"]) assert.ok(!names.includes(hidden), `${hidden} is in a person's library`);
    const text = JSON.stringify(catalog);
    for (const secret of ["own-habit", "other-habit", "ab12cd", "ef34gh"]) assert.ok(!text.includes(secret), `${secret} must not reach the administrator`);
  });
});

test("the agents' column is exactly what a dispatched worker is given", async () => {
  await withWorld(async ({ root, store }) => {
    const catalog = await buildCatalog({ tenant: tenant(), store, repoRoot: root });
    const forAgents = catalog.skills.filter((s) => s.agents).map((s) => s.name).sort();
    assert.deepEqual(forAgents, workerSkills(root).map((s) => s.name).sort());
  });
});

test("a voice-only product skill names its voices, and one open to every voice names none", async () => {
  await withWorld(async ({ root, store }) => {
    const rows = byName(await buildCatalog({ tenant: tenant(), store, repoRoot: root }));
    assert.deepEqual(rows["narrow-one"].voiceNames, ["Acme"]);
    assert.equal(rows["asking-in-chat"].voiceNames, null);
  });
});

test("the tenant's switches are honoured: no head trees means no voice reads a product skill, no workers means no agent does", async () => {
  await withWorld(async ({ root, store }) => {
    const off = byName(await buildCatalog({ tenant: tenant({ skillTrees: { head: false, workers: false } }), store, repoRoot: root }));
    for (const name of ["using-memory", "asking-in-chat", "opening-changes"]) assert.deepEqual([off[name].voices, off[name].agents], [false, false], name);
    assert.equal(off["weekly-report"].voices, true, "the team's skills do not depend on the product trees");
    const restricted = byName(await buildCatalog({ tenant: tenant({ skillTrees: { head: true, workers: true, voices: ["chat"] } }), store, repoRoot: root }));
    assert.equal(restricted["narrow-one"].voices, false, "the skill names a voice the tenant does not let see product skills");
  });
});

test("personal skills are counted with the number of people and never listed", async () => {
  await withWorld(async ({ root, store }) => {
    const docs = [
      { author: "u1", name: "wrens-checklist", source: "user" },
      { author: "u1", name: "private-notes", source: "user" },
      { author: "u2", name: "my-quote-habit", source: "user" },
      { author: "u3", name: "deployment-copy", source: "deployment" },
    ];
    const catalog = await buildCatalog({ tenant: tenant(), store, mongo: mongoWith(docs), repoRoot: root });
    assert.deepEqual(catalog.personal, { skills: 3, people: 2 });
    const text = JSON.stringify(catalog);
    for (const secret of ["wrens-checklist", "private-notes", "my-quote-habit", "u1", "u2"]) assert.ok(!text.includes(secret), `${secret} must not reach the administrator`);
    assert.ok(catalog.skills.every((s) => s.origin !== "personal"));
  });
});

test("an unreadable head database is null, not a zero that would read as none", async () => {
  assert.equal(await personalCounts({ db: async () => { throw new Error("down"); } }), null);
  assert.equal(await personalCounts(null), null);
});

// ---- the sources of every person's library (LOR-932) ----------------------------------------------

// User ids shaped like the head's, built here so no key-shaped literal sits in the tree (the secrets scan reads one as a key).
const userId = (last) => `${"65f0c1a2b3c4d5e6f7a8b9c"}${last}`;
const KEY_A = userId(0);
const KEY_B = userId(1);
const KEY_GONE = userId(2);
const record = (id, url, extra = {}) => ({ id, url, path: "", ref: null, status: null, skills: [], ...extra });
const fakeStore = (bySource) => ({ libraryKeys: () => Object.keys(bySource), sources: (key) => ({ list: () => bySource[key] }), teamList: async () => [], names: () => [] });
/** A mongo whose `users` collection holds these people. */
const usersMongo = (users) => ({ db: async () => ({ collection: (name) => ({ find: () => ({ toArray: async () => { assert.equal(name, "users"); return users; } }) }) }) });

test("the catalog lists every person's external sources with the owner, the last fetch and a count of skills, sorted by owner then id", async () => {
  const store = fakeStore({
    [KEY_B]: [record("zeta", "https://github.com/z/z", { ref: "main", skills: ["x"], status: { state: "failed", at: "2026-11-02T10:00:00Z", okAt: "2026-11-01T10:00:00Z", error: "clone failed", commit: "c0ffee", skipped: [{ name: "secret-name" }] } })],
    [KEY_A]: [record("beta", "https://github.com/b/b", { skills: ["one", "two"], status: { state: "ok", at: "2026-11-03T10:00:00Z", okAt: "2026-11-03T10:00:00Z", commit: "abc", error: null } }), record("alpha", "https://github.com/a/a")],
    [KEY_GONE]: [record("orphan", "https://github.com/o/o")],
  });
  const mongo = usersMongo([{ _id: KEY_A, email: "ada@example.com", name: "Ada" }, { _id: KEY_B, email: "bob@example.com" }, { _id: "not a key!", email: "x@example.com" }]);
  const { sources } = await buildCatalog({ tenant: tenant(), store, mongo, repoRoot: mkdtempSync(join(tmpdir(), "skills-catalog-empty-")) });
  assert.deepEqual(sources, [
    { id: "alpha", url: "https://github.com/a/a", ref: null, owner: { email: "ada@example.com", name: "Ada" }, status: null, skills: 0 },
    { id: "beta", url: "https://github.com/b/b", ref: null, owner: { email: "ada@example.com", name: "Ada" }, status: { state: "ok", at: "2026-11-03T10:00:00Z", okAt: "2026-11-03T10:00:00Z" }, skills: 2 },
    { id: "zeta", url: "https://github.com/z/z", ref: "main", owner: { email: "bob@example.com", name: null }, status: { state: "failed", at: "2026-11-02T10:00:00Z", okAt: "2026-11-01T10:00:00Z", error: "clone failed" }, skills: 1 },
    { id: "orphan", url: "https://github.com/o/o", ref: null, owner: null, status: null, skills: 0 },
  ]);
  assert.ok(!JSON.stringify(sources).includes("secret-name"), "a skill name never reaches the administrator");
});

test("an unreadable or absent head database leaves the sources with no owner, and never fails the catalog", async () => {
  const store = fakeStore({ [KEY_A]: [record("alpha", "https://github.com/a/a")] });
  const repoRoot = mkdtempSync(join(tmpdir(), "skills-catalog-empty-"));
  for (const mongo of [null, { db: async () => { throw new Error("down"); } }]) {
    const { sources } = await buildCatalog({ tenant: tenant(), store, mongo, repoRoot });
    assert.deepEqual(sources.map((s) => [s.id, s.owner]), [["alpha", null]]);
  }
});

// ---- the route ------------------------------------------------------------------------------------

const GRANTS = { "admin@example.com": ["settings.read", "settings.write"], "reader@example.com": ["settings.read"] };
const authorize = (headers, capability) => {
  const email = headers["x-assistant-identity"];
  if (!email) return { ok: false, status: 401, reason: "the request names nobody" };
  return (GRANTS[email] ?? []).includes(capability) ? { ok: true, caller: { email } } : { ok: false, status: 403, reason: `no ${capability}` };
};

test("GET /v1/team/catalog needs settings.read and answers the same to a reader and an administrator", async () => {
  await withWorld(async ({ root, store }) => {
    const catalog = () => buildCatalog({ tenant: tenant(), store, mongo: mongoWith([{ author: "u1", source: "user" }]), repoRoot: root });
    const server = serveMcp({ port: 0, token: "t", serverName: "skills", tools: [], call: async () => ({ text: "" }), http: createTeamRoutes({ store, authorize, catalog }) });
    await new Promise((resolve) => server.once("listening", resolve));
    const get = async (who) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/team/catalog`, { headers: { authorization: "Bearer t", ...(who ? { "x-assistant-identity": who } : {}) } });
      return { status: res.status, body: await res.json() };
    };
    try {
      assert.equal((await get(null)).status, 401);
      assert.equal((await get("stranger@example.com")).status, 403);
      const reader = await get("reader@example.com");
      assert.equal(reader.status, 200);
      assert.deepEqual(reader.body, (await get("admin@example.com")).body);
      assert.deepEqual(reader.body.personal, { skills: 1, people: 1 });
      assert.ok(reader.body.skills.some((s) => s.name === "using-memory" && s.agents));
    } finally {
      server.close();
    }
  });
});

test("a team skill cannot take the name of a page of the API, so /catalog never shadows one", async () => {
  await withWorld(async ({ store }) => {
    await assert.rejects(store.teamWrite({ name: "catalog", description: desc("catalog applies"), body: "x" }, ADMIN), /reserved/);
  });
});
