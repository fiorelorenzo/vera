// A person's export at a service's door (`route.mjs`), read back by the head's own reader and written as the archive's files: who may ask, what comes,
// what does not fit, and that no name in an answer reaches outside the folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { createArtifactStore } from "../services/artifacts/store.mjs";
import { memoryExporters, teamMemoryExporters } from "../services/memory-gate/export.mjs";
import { artifactsExporters } from "../services/artifacts/export.mjs";
import { teamSettingsExporters, withoutValues } from "../services/settings/export.mjs";
import { projectsExporters, teamProjectsExporters } from "../services/projects/export.mjs";
import { ObjectId } from "mongodb";
import { createRecords } from "../services/projects/records.mjs";
import { createStore as createProjectStore } from "../services/projects/store.mjs";
import { workspaceExporters } from "../services/workspace/export.mjs";
import { createDrafts } from "../services/workspace/desktop-drafts.mjs";
import { ownsRecord } from "../tenant/scope.mjs";
import { createErasureRoute } from "./route.mjs";
import { needsProc } from "../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const { createStaging, resumed, readBundle } = createRequire(import.meta.url)("../../apps/librechat/api/server/services/tenantExportBundle.js");
const ADA = "a".repeat(24);
const OWNER = "f".repeat(24);
const tenant = { id: "t", access: { owner: "owner@example.com", ownerUserId: OWNER } };

async function door(t, exporters) {
  const dir = mkdtempSync(join(tmpdir(), "export-"));
  const keys = testIdentity("t");
  const route = createErasureRoute({ tenant: () => tenant, key: () => readServiceIdentityKey("t"), secret: () => "k".repeat(64), erase: async () => ({}), remaining: async () => ({}), exporters });
  const server = createServer(async (req, res) => {
    if (!(await route(req, res))) res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ask = (claims, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/export`, { method: "POST", headers: { ...(claims ? { [IDENTITY_HEADER]: signIdentity(claims, keys.head) } : {}), ...headers } });
  return { dir, ask, drop: () => server.closeAllConnections() };
}

const staged = async (dir, response, limit = 1024 * 1024) => {
  const work = join(dir, "work");
  mkdirSync(work);
  const staging = createStaging(work, { limit });
  const results = await readBundle(response.body, staging);
  return { results, files: Object.fromEntries(staging.files.map((file) => [file.name, readFileSync(file.source, "utf8")])), skipped: staging.skipped.map((file) => file.name) };
};

test("the door gives a person's part to the export identity alone, the owner's too", async (t) => {
  const { dir, ask } = await door(t, {
    async notes({ userId }, out) {
      await out.file("notes/who.txt", userId);
    },
    async nothing() {},
  });
  assert.equal((await ask(null)).status, 401);
  assert.equal((await ask({ uid: ADA, email: "ada@example.com", aud: "erasure" })).status, 401, "the erasure's identity opens no export");
  assert.equal((await ask({ uid: ADA, email: "ada@example.com", aud: "pages" })).status, 401);
  const { results, files } = await staged(dir, await ask({ uid: OWNER, email: "owner@example.com", aud: "export" }));
  assert.deepEqual(results, { notes: { state: "done", count: 1 }, nothing: { state: "nothing" } });
  assert.deepEqual(files, { "notes/who.txt": OWNER });
});

test("files come whole, a link is not followed, one that does not fit is named, a store that fails says so", { skip: NO_PROC }, async (t) => {
  const source = mkdtempSync(join(tmpdir(), "export-source-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  mkdirSync(join(source, "sub"));
  writeFileSync(join(source, "sub", "small"), "x".repeat(10));
  writeFileSync(join(source, "empty"), "");
  writeFileSync(join(source, "large"), "y".repeat(5000));
  writeFileSync(join(source, "..", "outside-secret"), "not theirs");
  t.after(() => rmSync(join(source, "..", "outside-secret"), { force: true }));
  symlinkSync(join(source, "..", "outside-secret"), join(source, "link"));
  const { dir, ask } = await door(t, {
    files: (_person, out) => out.tree("files", source),
    async broken() {
      throw new Error("the archive does not answer");
    },
  });
  const { results, files, skipped } = await staged(dir, await ask({ uid: ADA, email: "ada@example.com", aud: "export" }, { "x-vera-export-budget": "1000" }));
  assert.deepEqual(files, { "files/sub/small": "x".repeat(10), "files/empty": "" });
  assert.deepEqual(skipped, ["files/large"]);
  assert.equal(results.files.state, "done");
  assert.equal(results.broken.state, "failed");
});

test("a folder nested past any name an export keeps is named as left out, and what is above it comes", { skip: NO_PROC }, async (t) => {
  const source = mkdtempSync(join(tmpdir(), "export-deep-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const deep = join(source, ...Array(12).fill("d".repeat(200)));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(source, "d".repeat(200), "near"), "here");
  writeFileSync(join(deep, "far"), "too deep");
  const { dir, ask } = await door(t, { files: (_person, out) => out.tree("files", source) });
  const { results, files, skipped } = await staged(dir, await ask({ uid: ADA, email: "ada@example.com", aud: "export" }));
  assert.deepEqual(Object.values(files), ["here"]);
  assert.equal(skipped.length, 1);
  assert.equal(results.files.state, "done");
});

test("no name in an answer leaves the folder, two files never take one name, and an answer cut short is none", async (t) => {
  const { dir, ask } = await door(t, {
    async names(_person, out) {
      await out.file("../../etc/passwd", "1");
      await out.file("/root\\..\\x:y", "2");
      await out.file("a/Note.md", "3");
      await out.file("a/note.md", "4");
      await out.file("a", "5");
    },
  });
  const { files } = await staged(dir, await ask({ uid: ADA, email: "ada@example.com", aud: "export" }));
  assert.deepEqual(Object.keys(files), ["etc/passwd", "root/x y", "a/Note.md", "a/note (2).md", "a (2)"]);
  const work = join(dir, "cut");
  mkdirSync(work);
  const cut = (async function* () {
    yield Buffer.from('{"f":"half","n":10}\nabc');
  })();
  await assert.rejects(readBundle(cut, createStaging(work, { limit: 100 })), /cut/);
});

/** What `exporters` write for `person`, by name. */
async function run(t, exporters, person) {
  const dir = mkdtempSync(join(tmpdir(), "export-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const staging = createStaging(dir, { limit: 1024 * 1024 });
  const part = {
    file: (name, content) => staging.file(name, content),
    json: (name, value) => staging.json(name, value),
    append: (name, content) => staging.append(name, [Buffer.from(content)]),
    checkpoint: async () => {},
    copy: (name, source) => staging.file(name, readFileSync(source)),
    async tree(prefix, from) {
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isDirectory()) await part.tree(`${prefix}/${entry.name}`, join(from, entry.name));
        else await part.copy(`${prefix}/${entry.name}`, join(from, entry.name));
      }
    },
  };
  for (const exporter of Object.values(exporters)) await exporter(person, part);
  return Object.fromEntries(staging.files.map((file) => [file.name, readFileSync(file.source, "utf8")]));
}

test("of a project page somebody else wrote too, only the lines a person added are theirs; a page only they wrote comes whole with its history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "export-projects-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createProjectStore({ root });
  const person = (email) => ({ kind: "person", email });
  const id = "1".repeat(24);
  await store.write(id, [{ path: "both.md", content: "grace wrote this\n" }], person("grace@example.com"));
  const base = async (path) => (await store.files(id)).find((file) => file.path === path).version;
  await store.write(id, [{ path: "both.md", content: "grace wrote this\nada added this\n", base: await base("both.md") }], person("ada@example.com"));
  await store.write(id, [{ path: "own.md", content: "one\n" }], { kind: "voice", voice: "chat", email: "ada@example.com" });
  await store.write(id, [{ path: "own.md", content: "two\n", base: await base("own.md") }], person("ada@example.com"));
  const records = { list: async () => [{ id, userId: ADA, name: "Team: plan" }], teamsOwnedFrom: async () => [] };

  const files = await run(t, projectsExporters({ records, store }), { userId: ADA, addresses: ["ada@example.com"] });
  const folder = `projects/Team plan (${id})`;
  assert.equal(files[`${folder}/pages/own.md`], "two\n");
  assert.deepEqual(Object.entries(files).filter(([name]) => name.startsWith(`${folder}/history/own.md/`)).map(([, content]) => content).sort(), ["one\n", "two\n"]);
  assert.match(files[`${folder}/your lines in shared pages/both.md`], /ada added this/);
  assert.doesNotMatch(Object.values(files).join("\n"), /grace wrote this/);

  // Grace's page copied under a new name by Ada: only Ada has ever written that file, and it is still Grace's words.
  await store.write(id, [{ path: "moved.md", content: "grace wrote this\nada wrote her own line\n" }], person("ada@example.com"));
  const after = await run(t, projectsExporters({ records, store }), { userId: ADA, addresses: ["ada@example.com"] });
  assert.match(after[`${folder}/your lines in shared pages/moved.md`], /ada wrote her own line/);
  assert.equal(after[`${folder}/pages/moved.md`], undefined);
  assert.doesNotMatch(Object.values(after).join("\n"), /grace wrote this/);

  // A name with a quote in it, which git quotes in a line listing: Grace's page, in a project Ada wrote one line in, is still not Ada's.
  await store.write(id, [{ path: 'Notes "Q3".md', content: "the figures of the quarter are grace's\n" }], person("grace@example.com"));
  await store.write(id, [{ path: 'Plan "Q4".md', content: "ada wrote this plan alone\n" }], person("ada@example.com"));
  // A short line copied into a page only Ada ever wrote: still Grace's.
  await store.write(id, [{ path: "list.md", content: "Ann 5550\n" }], person("grace@example.com"));
  await store.write(id, [{ path: "copied.md", content: "Ann 5550\n" }], person("ada@example.com"));
  const quoted = await run(t, projectsExporters({ records, store }), { userId: ADA, addresses: ["ada@example.com"] });
  const all = Object.entries(quoted).map(([name, text]) => `${name}\n${text}`).join("\n");
  assert.doesNotMatch(all, /figures of the quarter|Ann 5550|Notes /);
  assert.equal(Object.keys(quoted).filter((name) => /Plan .Q4.\.md/.test(name) && name.includes("/pages/")).length, 1);
  assert.equal(Object.keys(quoted).some((name) => name.includes("/history/Plan ")), true);
});

test("a project a team owns is in the team's folder and not in the folder of whom it came from, who keeps what they wrote in others'", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "export-given-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createProjectStore({ root });
  const [given, kept, theirs] = ["1", "2", "3"].map((c) => c.repeat(24));
  for (const id of [given, kept, theirs]) await store.write(id, [{ path: "status.md", content: `ada in ${id[0]}\n` }], { kind: "person", email: "ada@example.com" });
  const GRACE = "b".repeat(24);
  const data = {
    chatprojects: [
      { _id: new ObjectId(given), user: ADA, teamId: new ObjectId() },
      { _id: new ObjectId(kept), user: ADA },
      { _id: new ObjectId(theirs), user: GRACE, teamId: new ObjectId() },
    ],
  };
  const matches = (row, filter) => Object.entries(filter).every(([key, wanted]) => (wanted?.$in ? wanted.$in.some((one) => String(one) === String(row[key])) : typeof wanted === "object" && "$ne" in wanted ? row[key] != null : String(row[key]) === String(wanted)));
  const read = createRecords({ mongo: { db: async () => ({ collection: (name) => ({ find: (filter) => ({ toArray: async () => (data[name] ?? []).filter((row) => matches(row, filter)) }) }) }) } });
  const records = { list: async () => [], teamsOwnedFrom: read.teamsOwnedFrom };

  const files = await run(t, projectsExporters({ records, store }), { userId: ADA, addresses: ["ada@example.com"] });
  const folders = [...new Set(Object.keys(files).map((name) => name.split("/")[1]))].sort();
  assert.deepEqual(folders, [`shared project (${kept})`, `shared project (${theirs})`]);
  assert.equal(Object.values(files).join("").includes(`ada in 1`), false);
});

test("the team's folder holds a team's and everybody's project pages, never one a person made for themselves", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "export-team-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createProjectStore({ root });
  const [own, team, everybody, home, withOne] = ["1", "2", "3", "4", "5"].map((c) => c.repeat(24));
  for (const [id, text] of [[own, "ada's own"], [team, "the team's"], [everybody, "for everybody"], [home, "for the installation"], [withOne, "bea's, shown to ada"], [`frame-${ADA}`, "ada's starting page"]]) await store.write(id, [{ path: "status.md", content: `${text}\n` }], { kind: "person", email: "ada@example.com" });
  const doc = (id, more) => ({ _id: new ObjectId(id), user: ADA, ...more });
  const grant = (id, principalType, principalId) => ({ resourceType: "project", resourceId: new ObjectId(id), principalType, principalId, permBits: 1 });
  const house = new ObjectId();
  const data = {
    chatprojects: [doc(own), doc(team, { teamId: new ObjectId() }), doc(everybody), doc(home), doc(withOne)],
    verateams: [{ _id: house, kind: "home" }],
    aclentries: [grant(everybody, "public"), grant(home, "team", house), grant(withOne, "user", new ObjectId(ADA))],
  };
  const matches = (row, filter) => Object.entries(filter).every(([key, wanted]) => (key === "$or" ? wanted.some((one) => matches(row, one)) : wanted?.$in ? wanted.$in.some((one) => String(one) === String(row[key])) : String(row[key]) === String(wanted)));
  const records = createRecords({ mongo: { db: async () => ({ collection: (name) => ({ find: (filter) => ({ toArray: async () => data[name].filter((row) => matches(row, filter)) }) }) }) } });
  const files = await run(t, teamProjectsExporters({ records, store }), { userId: ADA });
  assert.deepEqual(Object.keys(files).sort(), [team, everybody, home].map((id) => `projects/${id}/status.md`));
});

test("an artifact shared with a person is its owner's, and theirs says who it is shared with only as a number, with no public link's secret", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "export-artifacts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const GRACE = "b".repeat(24);
  const put = (slug, manifest) => {
    mkdirSync(join(dir, slug), { recursive: true });
    writeFileSync(join(dir, slug, "index.html"), `<p>${slug}</p>`);
    writeFileSync(join(dir, slug, "artifact.json"), JSON.stringify({ slug, title: slug, createdAt: "2026-12-01T00:00:00Z", expiresAt: null, ...manifest }));
  };
  put("mine", { userId: ADA, share: { users: [GRACE] }, publicToken: "s".repeat(32) });
  put("hers", { userId: GRACE, share: { users: [ADA] } });
  put("unstamped", {});
  const access = { owns: (record, caller) => ownsRecord(caller, record?.userId), stamp: () => ({}) };
  const files = await run(t, artifactsExporters({ store: createArtifactStore({ dir, access }) }), { userId: ADA, addresses: ["ada@example.com"] });
  assert.deepEqual(Object.keys(files).sort(), ["artifacts/mine (mine).json", "artifacts/mine (mine)/index.html"]);
  assert.doesNotMatch(Object.values(files).join("\n"), new RegExp(`${GRACE}|s{32}`));
});

test("the workspace gives a person's files and trash, never the home of their runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "export-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const person = join(dir, "people", `u-${ADA}`);
  const put = (path, content) => {
    mkdirSync(join(person, path, ".."), { recursive: true });
    writeFileSync(join(person, path), content);
  };
  put("files/vera/note.txt", "kept");
  put("trash/vera/slot/item", "deleted");
  put("trash/vera/slot/meta.json", JSON.stringify({ path: "old/draft.txt" }));
  put("home/.netrc", "a key a run used");
  const drafts = createDrafts({ dir, tenantId: "acme" });
  await drafts.write({ userId: ADA, voice: "vera" }, { name: "report.odt", bytes: Buffer.from("saved, not copied"), source: null, replace: false, out: { made: [], last: null, lost: false } });
  const files = await run(t, workspaceExporters({ dir, drafts }), { userId: ADA });
  assert.deepEqual(files, { "files/vera/note.txt": "kept", "files/deleted/vera/slot/old/draft.txt": "deleted", "files/not copied back/vera/report.odt": "saved, not copied" });
});

test("an export while a desktop draft is written or replaced takes the whole of it and removes nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "export-drafts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const drafts = createDrafts({ dir, tenantId: "acme" });
  const owner = { userId: ADA, voice: "vera" };
  const write = (text) => drafts.write(owner, { name: "report.odt", bytes: Buffer.from(text), source: null, replace: false, out: { made: [], last: null, lost: false } });
  const exported = async () => {
    const files = [];
    const out = { tree: async () => {}, copy: async () => {}, file: async (path, bytes) => files.push(bytes.toString()) };
    await workspaceExporters({ dir, drafts }).files({ userId: ADA }, out);
    return files;
  };
  for (let i = 0; i < 30; i++) {
    await drafts.remove(owner);
    for (const text of ["first", "second"]) {
      const [, files] = await Promise.all([write(text), exported()]);
      assert.deepEqual(files, [text]);
      assert.equal((await drafts.read(owner))?.name, "report.odt");
    }
  }
});

// A run can leave a link anywhere it writes; the export reads with the service's eyes, which see everybody.
test("a link a run left, thrown away or not, never gives somebody else's files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "export-links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const theirs = join(dir, "people", `u-${"b".repeat(24)}`, "files", "vera");
  mkdirSync(theirs, { recursive: true });
  writeFileSync(join(theirs, "secret.txt"), "somebody else's");
  const person = join(dir, "people", `u-${ADA}`);
  mkdirSync(join(person, "files", "vera"), { recursive: true });
  mkdirSync(join(person, "trash", "vera", "slot"), { recursive: true });
  symlinkSync(theirs, join(person, "trash", "vera", "slot", "item"));
  symlinkSync(theirs, join(person, "files", "vera", "folder"));
  symlinkSync(join(theirs, "secret.txt"), join(person, "files", "vera", "file"));
  const route = await door(t, workspaceExporters({ dir, drafts: createDrafts({ dir, tenantId: "acme" }) }));
  const { files } = await staged(route.dir, await route.ask({ uid: ADA, email: "ada@example.com", aud: "export" }));
  assert.deepEqual(files, {});
});

test("of the shared memory only what carries the person's account id is theirs", async (t) => {
  const GRACE = "b".repeat(24);
  const banks = { "team-t": [{ text: "from ada", tags: [`by:${ADA}`] }, { text: "from grace", tags: [`by:${GRACE}`] }] };
  const hindsight = createServer((req, res) => {
    const url = new URL(req.url, "http://hindsight");
    const [, bank] = /^\/v1\/default\/banks\/([^/]+)\/memories\/list$/.exec(url.pathname) ?? [];
    const items = bank && url.searchParams.get("type") === "world" ? banks[bank] : [];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bank ? { items } : { banks: Object.keys(banks).map((bank_id) => ({ bank_id })) }));
  });
  await new Promise((done) => hindsight.listen(0, "127.0.0.1", done));
  t.after(() => hindsight.close());
  const memory = { id: "t", access: {}, servers: [{ name: "memory", memory: "personal", identity: "me-t" }, { name: "team", memory: "group", identity: "team-t" }] };
  const exporters = memoryExporters({ tenant: () => memory, hindsightUrl: `http://127.0.0.1:${hindsight.address().port}`, hindsightKey: "k" });
  const files = await run(t, exporters, { userId: ADA });
  assert.match(files["memory/added to the shared memory.md"], /from ada/);
  assert.doesNotMatch(Object.values(files).join("\n"), /from grace/);
});

test("an installation's export gives the shared memory whole, page by page", async (t) => {
  const limits = [];
  const hindsight = createServer((req, res) => {
    const url = new URL(req.url, "http://hindsight");
    const answer = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname.endsWith("/banks")) return answer({ banks: [{ bank_id: "team-t" }] });
    const [offset, limit] = [Number(url.searchParams.get("offset")), Number(url.searchParams.get("limit"))];
    const held = url.searchParams.get("type") === "world" ? 1200 : 0;
    limits.push(limit);
    answer({ items: Array.from({ length: Math.max(0, Math.min(limit, held - offset)) }, (_, i) => ({ id: offset + i, text: `shared ${offset + i}.` })) });
  });
  await new Promise((done) => hindsight.listen(0, "127.0.0.1", done));
  t.after(() => hindsight.close());
  const memory = { id: "t", access: {}, servers: [{ name: "team", memory: "group", identity: "team-t" }] };
  const files = await run(t, teamMemoryExporters({ tenant: () => memory, hindsightUrl: `http://127.0.0.1:${hindsight.address().port}`, hindsightKey: "k" }), { userId: ADA });
  assert.equal(JSON.parse(files["memory/shared memory.json"]).length, 1200);
  assert.ok(limits.every((limit) => limit <= 500));
});

// The size an installation really has: held whole it took the gate past its heap and killed it, at every attempt.
test("100,000 memories come page by page, and after a cut in the middle the answer goes on from where it stood", async (t) => {
  const TOTAL = 100_000;
  const asked = [];
  let cutAt = 60_000;
  const hindsight = createServer((req, res) => {
    const url = new URL(req.url, "http://hindsight");
    const answer = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname.endsWith("/banks")) return answer({ banks: [{ bank_id: "me-t", name: "me" }] });
    if (url.pathname.endsWith("/mental-models")) return answer({ items: [] });
    const [type, offset, limit] = [url.searchParams.get("type"), Number(url.searchParams.get("offset")), Number(url.searchParams.get("limit"))];
    const held = type === "world" ? TOTAL : 0;
    asked.push({ type, offset });
    if (type === "world" && offset === cutAt) {
      cutAt = -1;
      return void door_.cut();
    }
    setTimeout(() => answer({ items: Array.from({ length: Math.max(0, Math.min(limit, held - offset)) }, (_, i) => ({ id: offset + i, text: `memory ${offset + i} ${"x".repeat(400)}` })) }), 1);
  });
  await new Promise((done) => hindsight.listen(0, "127.0.0.1", done));
  t.after(() => hindsight.close());
  const memory = { id: "t", access: tenant.access, servers: [{ name: "memory", memory: "personal", identity: "me-t" }] };
  const door_ = await door(t, memoryExporters({ tenant: () => memory, hindsightUrl: `http://127.0.0.1:${hindsight.address().port}`, hindsightKey: "k" }));
  const work = join(door_.dir, "work");
  mkdirSync(work);

  door_.cut = door_.drop;
  const attempt = async (kept, at) => {
    const staging = createStaging(work, { limit: 1024 ** 3, from: kept });
    await staging.trim();
    const state = { at, kept };
    const response = await door_.ask({ uid: OWNER, email: "owner@example.com", aud: "export" }, at ? { "x-vera-export-resume": Buffer.from(JSON.stringify(at)).toString("base64url") } : {});
    try {
      state.results = await readBundle(response.body, staging, {
        checkpoint: (value) => {
          state.at = value;
          state.kept = resumed(state.kept, structuredClone(staging.delta()));
        },
      });
    } catch (error) {
      state.error = error;
    }
    state.staging = staging;
    return state;
  };
  const first = await attempt(null, null);
  assert.ok(first.error, `the cut answer is not taken for whole ${JSON.stringify(first.results)}`);
  const stood = first.at.from.offset;
  assert.ok(stood >= 55_000 && stood <= 60_000, `it stood at ${stood}`);
  asked.length = 0;
  const second = await attempt(first.kept, first.at);
  assert.equal(second.error, undefined);
  assert.equal(asked[0].offset, stood, "what the head had is not asked for again");
  const files = Object.fromEntries(second.staging.files.map((file) => [file.name, file.source]));
  const ids = JSON.parse(readFileSync(files["memory/memories.json"], "utf8")).map((each) => each.id);
  assert.equal(ids.length, TOTAL);
  assert.equal(new Set(ids).size, TOTAL);
  assert.equal(readFileSync(files["memory/memories.md"], "utf8").split("\n").length - 1, TOTAL);
});

test("a file made in memory past what a service may hold is refused with a reason, and the other parts still come", async (t) => {
  const { dir, ask } = await door(t, {
    async huge(_person, out) {
      await out.file("huge.txt", Buffer.alloc(33 * 1024 * 1024));
    },
    async small(_person, out) {
      await out.file("small.txt", "kept");
    },
  });
  const { results, files } = await staged(dir, await ask({ uid: ADA, email: "ada@example.com", aud: "export" }));
  assert.match(results.huge.detail, /too large to hold/);
  assert.deepEqual(files, { "small.txt": "kept" });
});

test("the configuration goes out with no credential's value in it, and what has to be typed again is listed", async (t) => {
  const tenant = {
    id: "t",
    secrets: { CRM_KEY: { type: "static", owner: "ada@example.com" } },
    servers: [{ name: "crm", owner: "ada@example.com", transport: { url: "https://crm.example.com/mcp/zz-path-key?token=zz-query-key", headers: { Authorization: "Bearer zz-literal", "X-Ref": "${CRM_KEY}" }, env: { MODE: "zz-env-value" }, args: ["--api-key", "zz-argument"], database: "postgres://user:zz-password@db.example.com/zz-name" } }],
    models: { providers: [{ label: "Anthropic", apiKey: "zz-api-key" }] },
  };
  const files = await run(t, teamSettingsExporters({ tenantNow: async () => tenant, store: { history: async () => [] } }), { userId: ADA });
  const all = Object.values(files).join("\n");
  assert.doesNotMatch(all, /zz-/);
  assert.equal(withoutValues(tenant).servers[0].transport.headers["X-Ref"], "${CRM_KEY}");
  assert.equal(withoutValues(tenant).servers[0].transport.database, "postgres://db.example.com");
  assert.match(files["to-type-again.md"], /CRM_KEY/);
  assert.match(files["to-type-again.md"], /Anthropic/);
});
