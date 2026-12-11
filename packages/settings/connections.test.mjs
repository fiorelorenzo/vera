// LOR-838: a connector a person adds is theirs. What the Connections page's routes do for a person without `settings.read` or `settings.write`, and
// what nobody else (an administrator included) can do with the result.
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { canReachServer } from "@assistant/core/scope.mjs";
import { parseTenantText } from "@assistant/core/tenant.mjs";
import { makeSettings } from "./test-support.mjs";
import { planOps } from "./connections.mjs";
import { mayAddRepos } from "./repos.mjs";
import { personalVerdict } from "./personal.mjs";

const person = (email) => ({ email, name: email, userId: `u-${email}` });
const OWNER = person("sam@example.com");
const ANN = person("ann@example.com");
const BEN = person("ben@example.com");
const CAL = person("cal@example.com");
const DEE = person("dee@example.com");
const EDITOR = person("ed@example.com");

const ROLES = `
roles:
  - name: Adders
    members: [ann@example.com, ben@example.com]
    grants: [connectors.add_supported, connectors.add_custom, credentials.write]
    voices: [chat]
    capabilities: {}
  - name: Plain
    members: [cal@example.com]
    grants: []
    voices: [chat]
    capabilities: {}
  - name: Browsing
    members: [dee@example.com]
    grants: [browser.use]
    capabilities: {}
  - name: Editors
    members: [ed@example.com]
    grants: [settings.read, settings.write]
    capabilities: {}
`;

const CATALOG_URL = "https://mcp.catalog.example/linear";
const catalog = { match: (server) => (server.transport?.url === CATALOG_URL ? { id: "linear" } : null) };

const server = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "none" }, chatMenu: false, timeout: 30000, identity: "homebase", approval: { ask: [], deny: [] }, writeTools: [], ...extra });
const supported = (name = "linear") => server(name, CATALOG_URL, { auth: { kind: "oauth" }, gateUnclassified: true, readTools: ["list_*"] });
const keyed = (name = "crm") => server(name, `https://${name}.example.com/mcp`, { auth: { kind: "header", header: "Authorization", scheme: "Bearer", ref: `CONN_${name.toUpperCase()}_KEY` } });
/** What a wizard sends in personal mode: the server, no voice. */
const adding = (revision, value, extra = {}) => ({ ops: [{ op: "append", path: ["servers"], value }], expectedRevision: revision, ...extra });
const keyedAdding = (revision, name = "crm") => ({
  ops: [{ op: "set", path: ["credentials", `CONN_${name.toUpperCase()}_KEY`], value: `conn_${name}_key.secret` }, { op: "append", path: ["servers"], value: keyed(name) }],
  credentials: [{ ref: `CONN_${name.toUpperCase()}_KEY`, action: "set", value: "the-key-1234" }],
  expectedRevision: revision,
});

/** A browser registry that lists what was made. */
function fakeProfiles() {
  const adapter = {
    profiles: [{ name: "main", up: false, cdpUrl: "http://127.0.0.1:9391", slot: 1, purpose: "", services: [], pinned: false }],
    async list() {
      return { profiles: adapter.profiles.map((p) => ({ ...p })) };
    },
    async create({ name }) {
      adapter.profiles.push({ name, up: false, cdpUrl: `http://127.0.0.1:939${adapter.profiles.length + 1}`, slot: adapter.profiles.length + 1, purpose: "", services: [], pinned: false });
      return { name };
    },
    async remove({ name }) {
      adapter.profiles = adapter.profiles.filter((p) => p.name !== name);
      return { name, removed: true };
    },
  };
  return adapter;
}

async function make(t, { tenantText = (text) => `${text}\n${ROLES}`, profiles } = {}) {
  const adapter = profiles ?? fakeProfiles();
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), connectorCatalog: catalog, tenantText, browserProfilesFor: async () => adapter });
  t.after(s.cleanup);
  const tenantNow = async () => parseTenantText(await readFile(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  const revision = async (who) => (await s.settings.connections.view(who)).revision;
  return { ...s, adapter, tenantNow, revision };
}

const refused = (promise, status, match) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.status, status, err.message);
    if (match) assert.match(`${err.message} ${(err.problems ?? []).map((p) => p.message).join(" ")}`, match);
    return true;
  });

// ---- adding ---------------------------------------------------------------------------------------------------------------

test("a member who holds the add capabilities and not settings.read adds a catalog connector: stamped with their email, mounted on their voice, theirs alone", async (t) => {
  const s = await make(t);
  const view = await s.settings.connections.view(ANN);
  assert.deepEqual(view.may, { supported: true, custom: true, browser: false, repositories: false });
  assert.deepEqual(view.mine, []);
  assert.deepEqual(view.config.voices, [], "the page is told nothing about voices");
  await refused(s.settings.state(ANN), 403, /settings\.read/);

  const result = await s.settings.connections.change(ANN, adding(view.revision, supported()));
  assert.equal(result.unchanged, false);
  const tenant = await s.tenantNow();
  const linear = tenant.servers.find((x) => x.name === "linear");
  assert.equal(linear.owner, "ann@example.com", "the owner is who is signed in");
  assert.ok(tenant.voices.find((v) => v.id === "chat").servers.includes("linear"), "mounted on the voice her role lists");
  assert.equal(tenant.voices.filter((v) => v.servers.includes("linear")).length, 1, "and on no other");

  const history = await s.store.history({ limit: 1 });
  assert.equal(history[0].author.email, "ann@example.com", "the commit is hers");
  assert.equal(history[0].personal, true);
  const mine = await s.settings.connections.view(ANN);
  assert.deepEqual(mine.mine, ["linear"]);
  assert.equal(mine.config.servers.find((x) => x.name === "linear").owner, "ann@example.com");
  assert.ok(s.audit.list({ limit: 10 }).some((e) => e.action === "connection.change" && e.outcome === "ok"), "the audit names the action");
});

test("the page is told whether to offer its Repositories tab: whoever may add one on an installation with coding agents, and nobody on one without", async (t) => {
  const withAgents = await make(t, { tenantText: (text) => `${text}\n${ROLES.replace("grants: []", "grants: [dispatch.use]")}` });
  const offered = async (s, who) => (await s.settings.connections.view(who)).may.repositories;
  assert.equal(await offered(withAgents, CAL), true, "dispatch.use holds repositories.add: a person's own");
  assert.equal(await offered(withAgents, EDITOR), true, "settings.write: one shared with roles");
  assert.equal(await offered(withAgents, ANN), false, "adding connectors is not adding repositories");
  const loaded = await withAgents.tenantNow();
  const may = (features) => mayAddRepos({ ...loaded, features: { ...loaded.features, ...features } }, EDITOR.email, realCan);
  assert.equal(may({ dispatch: true }), true);
  assert.equal(may({ dispatch: false }), false, "no coding agents, no repositories to add");
});

test("the service stamps the owner whatever the request says", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, adding(await s.revision(ANN), { ...supported(), owner: "ben@example.com" }));
  assert.equal((await s.tenantNow()).servers.find((x) => x.name === "linear").owner, "ann@example.com");
});

test("reach is the owner's alone: another member and an administrator do not reach a personal connector, whatever role they hold", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, adding(await s.revision(ANN), supported()));
  const tenant = await s.tenantNow();
  const reaches = (who) => canReachServer(tenant, { email: who.email }, "linear");
  assert.equal(reaches(ANN), true);
  assert.equal(reaches(BEN), false, "a member of the same role");
  assert.equal(reaches(OWNER), false, "the owner of the installation");
  assert.equal(reaches(EDITOR), false, "someone who holds settings.write");
});

test("a custom connector with a key needs credentials.write like any other; one without the capability of its kind is refused", async (t) => {
  const s = await make(t);
  const keyedResult = await s.settings.connections.change(ANN, keyedAdding(await s.revision(ANN)));
  assert.equal(keyedResult.unchanged, false);
  assert.equal((await s.tenantNow()).servers.find((x) => x.name === "crm").owner, "ann@example.com");
  // Cal holds no add capability: she sees only what the page says she may do, and cannot add.
  const view = await s.settings.connections.view(CAL);
  assert.deepEqual(view.may, { supported: false, custom: false, browser: false, repositories: false });
  await refused(s.settings.connections.change(CAL, adding(view.revision, supported())), 403, /connectors\.add_supported/);
  assert.equal((await s.tenantNow()).servers.some((x) => x.name === "linear"), false, "nothing of the refused change was saved");
});

test("a name that is taken is a 409 name_taken", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, adding(await s.revision(ANN), supported("notes")));
  await assert.rejects(s.settings.connections.change(BEN, adding(await s.revision(BEN), supported("notes"))), (err) => err.status === 409 && err.code === "name_taken");
  await assert.rejects(s.settings.connections.change(BEN, adding(await s.revision(BEN), supported("memory"))), (err) => err.status === 409 && err.code === "name_taken");
});

test("this page changes your own connectors and nothing else: a voice, a role, a shared connector, a feature are refused", async (t) => {
  const s = await make(t);
  const revision = await s.revision(ANN);
  for (const op of [
    { op: "set", path: ["voices", 0, "label"], value: "Mine" },
    { op: "append", path: ["voices", 0, "servers"], value: "memory" },
    { op: "set", path: ["roles", 0, "grants"], value: ["settings.write"] },
    { op: "set", path: ["features", "watch"], value: false },
    { op: "unset", path: ["servers", 0] },
    { op: "set", path: ["servers", 0, "approval", "ask"], value: ["x"] },
  ]) {
    await refused(s.settings.connections.change(ANN, { ops: [op], expectedRevision: revision }), 403, /nothing else|not one of yours/);
  }
  await refused(s.settings.connections.change(ANN, { ops: [{ op: "append", path: ["servers"], value: supported() }] }), 422, /expectedRevision/);
  await refused(s.settings.connections.change(ANN, { ops: [{ op: "append", path: ["servers"], value: supported() }], expectedRevision: "0".repeat(40) }), 409);
  assert.deepEqual((await s.tenantNow()).servers.map((x) => x.name).includes("linear"), false);
});

test("a person who may do nothing here is refused before anything is written, a snapshot of hand edits included", async (t) => {
  const s = await make(t);
  await appendFile(join(s.dir, "tenant.yaml"), "\n# edited by hand\n");
  const before = (await s.store.history({ limit: 1 }))[0].id;
  await refused(s.settings.connections.change(CAL, adding(await s.revision(CAL), supported())), 403, /connectors\.add_supported/);
  await refused(s.settings.connections.undo(CAL, { commit: before }), 403, /connectors\.add_supported/);
  assert.equal((await s.store.history({ limit: 1 }))[0].id, before, "nothing was committed for her");
  assert.ok(s.audit.list({ limit: 10 }).some((e) => e.action === "connection.change" && e.outcome === "denied"));
});

// ---- nobody else ----------------------------------------------------------------------------------------------------------

test("another member and an administrator can neither test, edit, remove, classify nor take over a personal connector", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, keyedAdding(await s.revision(ANN), "crm"));
  const index = (await s.tenantNow()).servers.findIndex((x) => x.name === "crm");
  const revisionOf = async () => (await s.settings.state(OWNER)).revision;

  // The owner tests it (the test finds no key and says so, which is an answer); nobody else may ask.
  const own = await s.settings.testConnector(ANN, { server: "crm" });
  assert.equal(own.ok, false, "the owner's own test runs");
  await refused(s.settings.testConnector(BEN, { server: "crm" }), 404, /no connector/);
  await refused(s.settings.testConnector(OWNER, { server: "crm" }), 403, /another person's own/);
  await refused(s.settings.testConnector(EDITOR, { server: "crm" }), 403, /another person's own/);
  await refused(s.settings.recordConnectorCheck(OWNER, "crm", { ok: true }), 403, /another person's own/);
  await refused(s.settings.connections.check(OWNER, "crm", { ok: true }), 403, /another person's own/);
  assert.equal((await s.settings.connections.check(ANN, "crm", { ok: true, tools: 2 })).check.ok, true);

  // Nor change it through Settings, however it is asked.
  const attempts = [
    [{ op: "set", path: ["servers", index, "approval", "ask"], value: ["x"] }],
    [{ op: "set", path: ["servers", index, "owner"], value: "sam@example.com" }],
    [{ op: "unset", path: ["servers", index] }, { op: "set", path: ["voices", 0, "servers"], value: ["memory"] }],
  ];
  for (const ops of attempts) await refused(s.settings.change(OWNER, { ops, expectedRevision: await revisionOf() }), 403, /another person's own connector/);
  // Nor its key.
  await refused(s.settings.change(OWNER, { credentials: [{ ref: "CONN_CRM_KEY", action: "set", value: "stolen-key-1234" }], expectedRevision: await revisionOf() }), 403, /another person's own connector/);
  // Nor in the same breath as an ordinary edit: the ordinary edit does not carry it.
  await refused(s.settings.change(OWNER, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Fine" }, { op: "set", path: ["servers", index, "title"], value: "Mine now" }], expectedRevision: await revisionOf() }), 403, /another person's own connector/);
  // The owner of another one of ben's: BEN cannot edit it through the page either.
  await refused(s.settings.connections.change(BEN, { ops: [{ op: "set", path: ["servers", index, "approval", "ask"], value: ["x"] }], expectedRevision: await s.revision(BEN) }), 403, /not one of yours/);
  assert.equal((await s.tenantNow()).servers[index].owner, "ann@example.com");
  assert.equal(await s.settings.connectorLogo(OWNER, "crm"), null, "no picture is fetched for an administrator");

  // An ordinary change from Settings, meanwhile, goes through with the connector beside it unharmed.
  const fine = await s.settings.change(OWNER, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Fine" }], expectedRevision: await revisionOf() });
  assert.equal(fine.unchanged, false);
  assert.equal((await s.tenantNow()).servers[index].owner, "ann@example.com");
});

test("an administrator is shown a personal connector by its name and owner, nothing more", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, keyedAdding(await s.revision(ANN), "crm"));
  const state = await s.settings.state(OWNER);
  const stub = state.config.servers.find((x) => x.name === "crm");
  assert.deepEqual(stub, { name: "crm", owner: "ann@example.com", personal: true }, "no address, no sign-in");
  assert.deepEqual(state.personal, [{ name: "crm", owner: "ann@example.com" }]);
  assert.equal(state.config.servers.length, (await s.tenantNow()).servers.length, "at its own place: indexes do not move");
  assert.equal(state.credentials.some((row) => row.ref === "CONN_CRM_KEY"), false, "its key is not listed");
  assert.ok(state.ownServices.includes("crm"), "a role's connector picker leaves it out");
  assert.equal(JSON.stringify(state).includes("crm.example.com"), false);
  assert.equal(JSON.stringify(await s.settings.tools(OWNER)).includes("crm"), false);
  // Its author reads what the change held; an administrator reads the entry, not the patch.
  const commit = (await s.store.history({ limit: 1 }))[0].id;
  const seen = await s.settings.diff(OWNER, commit);
  assert.equal(seen.patch, "");
  assert.equal(seen.redacted, true);
  const catalogSeen = await s.settings.connectorCatalogView(OWNER);
  assert.equal(catalogSeen.entries.some((entry) => entry.added.includes("crm")), false);
});

test("Settings marks the reader's own personal connectors, and only theirs", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, keyedAdding(await s.revision(ANN), "crm"));
  await s.settings.connections.change(EDITOR, adding(await s.revision(EDITOR), supported("desk")));
  assert.deepEqual((await s.settings.state(EDITOR)).personal, [{ name: "crm", owner: "ann@example.com" }, { name: "desk", owner: "ed@example.com", mine: true }]);
  assert.deepEqual((await s.settings.state(OWNER)).personal, [{ name: "crm", owner: "ann@example.com" }, { name: "desk", owner: "ed@example.com" }]);
});

test("an administrator's own change and a person's: removing needs no capability, and takes the connector off every voice", async (t) => {
  // Cal has no add capability, and a connector of her own written before the capability was taken away.
  const s = await make(t, {
    tenantText: (text) => {
      const withRoles = `${text}\n${ROLES}`;
      return withRoles.replace("  - name: memory\n", "  - name: old-notes\n    owner: cal@example.com\n    transport:\n      kind: streamable-http\n      url: https://notes.example.com/mcp\n    auth:\n      kind: none\n    chatMenu: false\n    timeout: 30000\n    identity: homebase\n    approval:\n      ask: []\n      deny: []\n    writeTools: []\n\n  - name: memory\n").replace("    servers:\n      - memory\n", "    servers:\n      - old-notes\n      - memory\n");
    },
  });
  const view = await s.settings.connections.view(CAL);
  assert.deepEqual(view.mine, ["old-notes"]);
  const index = view.config.servers.findIndex((x) => x.name === "old-notes");
  const result = await s.settings.connections.change(CAL, { ops: [{ op: "unset", path: ["servers", index] }], expectedRevision: view.revision });
  assert.equal(result.unchanged, false);
  const tenant = await s.tenantNow();
  assert.equal(tenant.servers.some((x) => x.name === "old-notes"), false);
  assert.equal(tenant.voices.some((v) => v.servers.includes("old-notes")), false, "unmounted by the service");
});

test("a person edits which tools ask first on their own connector, and only that", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, adding(await s.revision(ANN), supported("notes")));
  const view = await s.settings.connections.view(ANN);
  const index = view.config.servers.findIndex((x) => x.name === "notes");
  const done = await s.settings.connections.change(ANN, { ops: [{ op: "set", path: ["servers", index, "approval", "ask"], value: ["create_page"] }], expectedRevision: view.revision });
  assert.equal(done.unchanged, false);
  assert.deepEqual((await s.tenantNow()).servers[index].approval.ask, ["create_page"]);
  await refused(s.settings.connections.change(ANN, { ops: [{ op: "set", path: ["servers", index, "name"], value: "other" }], expectedRevision: await s.revision(ANN) }), 403, /name and owner/);
  await refused(s.settings.connections.change(ANN, { ops: [{ op: "set", path: ["servers", index, "owner"], value: "ben@example.com" }], expectedRevision: await s.revision(ANN) }), 403, /name and owner/);
});

test("the generic path cannot make a connector for somebody else", async (t) => {
  const s = await make(t);
  const revision = (await s.settings.state(OWNER)).revision;
  await refused(s.settings.change(OWNER, { ops: [{ op: "append", path: ["servers"], value: { ...supported("notes"), owner: "ann@example.com" } }, { op: "append", path: ["voices", 0, "servers"], value: "notes" }], expectedRevision: revision }), 403, /someone else|Connections page/);
  // One of their own, from Settings, is the same thing as from the page.
  const ok = await s.settings.change(OWNER, { ops: [{ op: "append", path: ["servers"], value: { ...supported("notes"), owner: "sam@example.com" } }, { op: "append", path: ["voices", 0, "servers"], value: "notes" }], expectedRevision: revision });
  assert.equal(ok.unchanged, false);
});

// ---- the job and the undo --------------------------------------------------------------------------------------------------

test("a person follows the job of their own change, without its output, and nobody else's", async (t) => {
  const s = await make(t);
  const result = await s.settings.connections.change(ANN, adding(await s.revision(ANN), supported("notes")));
  await s.jobs.idle();
  const job = await s.settings.connections.job(ANN, result.job.id);
  assert.equal(job.status, "done");
  assert.deepEqual(Object.keys(job).sort(), ["id", "message", "restart", "status", "steps", "summary"]);
  assert.ok(job.steps.every((step) => Object.keys(step).sort().join() === "label,status"));
  await refused(s.settings.connections.job(BEN, result.job.id), 404);
  await refused(s.settings.connections.job(ANN, "nothing-like-it"), 404);
});

test("a person undoes the change they made as their own; another person, an administrator included, cannot", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, adding(await s.revision(ANN), supported("notes")));
  const commit = (await s.store.history({ limit: 1 }))[0].id;
  await refused(s.settings.connections.undo(BEN, { commit }), 404);
  await refused(s.settings.undo(OWNER, { commit }), 403, /only its owner undoes it/);
  await refused(s.settings.undo(EDITOR, { commit }), 403, /only its owner undoes it/);
  const undone = await s.settings.connections.undo(ANN, { commit });
  assert.equal(undone.unchanged, false);
  assert.equal((await s.tenantNow()).servers.some((x) => x.name === "notes"), false);
  // An ordinary change is not hers to undo through this page.
  const label = await s.settings.change(OWNER, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Other" }], expectedRevision: (await s.settings.state(OWNER)).revision });
  await refused(s.settings.connections.undo(ANN, { commit: label.commit }), 404);
});

// ---- signing in, browsers ---------------------------------------------------------------------------------------------------

test("the installation's connectors a person signs in to with their own account are listed, whole; the others are named stubs; another person's is a nameless one", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(BEN, adding(await s.revision(BEN), supported("notes")));
  const view = await s.settings.connections.view(ANN);
  assert.ok(view.signIns.includes("slack-acme"), "an OAuth connector the role reaches");
  assert.equal(view.signIns.includes("notes"), false, "another person's is not a sign-in of hers");
  const slack = view.config.servers.find((x) => x.name === "slack-acme");
  assert.equal(slack.transport.url, "https://mcp.slack.com/mcp", "whole, for the wizard's Check step");
  assert.deepEqual(view.config.servers.find((x) => x.name === "memory"), { name: "memory" }, "a shared server she does not sign in to is its name only");
  assert.ok(view.config.servers.some((x) => x.name === ""), "another person's own connector is a stub with no name");
  assert.equal(JSON.stringify(view).includes("notes"), false, "nothing of ben's connector, not even its name");
  // A person who can only sign in runs the check without being able to record it.
  const answer = await s.settings.connections.check(CAL, "slack-acme", { ok: true, tools: 4 });
  assert.deepEqual(answer, { ok: true, recorded: false });
  assert.equal((await s.settings.state(OWNER)).connectorChecks["slack-acme"], undefined);
  await refused(s.settings.recordConnectorCheck(CAL, "slack-acme", { ok: true }), 403);
  // An owner or a manager records it.
  assert.equal((await s.settings.connections.check(OWNER, "slack-acme", { ok: true, tools: 4 })).check.tools, 4);
});

test("a person's own browser profiles are theirs; an administrator's own list on this page does not hold other people's", async (t) => {
  const s = await make(t);
  const made = await s.settings.browsers.create(DEE, { name: "dee-work" });
  assert.equal(made.owner, "dee@example.com");
  assert.equal(made.mine, true);
  const mine = await s.settings.connections.view(DEE);
  assert.deepEqual(mine.browsers.profiles.map((p) => p.name), ["dee-work"]);
  assert.equal(mine.browsers.canCreate, true);
  assert.deepEqual(mine.may.browser, true);
  assert.deepEqual((await s.settings.connections.view(OWNER)).browsers.profiles.map((p) => p.name), ["main"], "an administrator manages any profile in Settings, but this page is their own: the one the installation's mount names for them");
  assert.deepEqual((await s.settings.browsers.list(OWNER)).profiles.map((p) => p.name).sort(), ["dee-work", "main"]);
  // Nobody else reaches it.
  await refused(s.settings.browsers.remove(CAL, "dee-work"), 403);
  assert.equal((await s.settings.connections.view(CAL)).browsers.enabled, true);
  assert.deepEqual((await s.settings.connections.browsers(CAL)).profiles, []);
  const removed = await s.settings.browsers.remove(DEE, "dee-work");
  assert.equal(removed.removed, true);
});

// ---- the plan ---------------------------------------------------------------------------------------------------------------

test("planOps: a new connector goes on the voices the person may use and never on a client's; with none left it is a 422 no_voice", () => {
  const tenant = { access: { owner: "sam@example.com" } };
  const config = { servers: [{ name: "mem" }], voices: [{ id: "chat", servers: [] }, { id: "acme", servers: ["mem"], client: "acme" }] };
  const value = server("notes", "https://notes.example.com/mcp", { owner: "someone@example.com" });
  const ops = planOps({ tenant, config }, { ops: [{ op: "append", path: ["servers"], value }] }, "Ann@Example.com");
  assert.equal(ops[0].value.owner, "ann@example.com", "stamped, lower case, over whatever came");
  assert.deepEqual(ops.slice(1), [{ op: "set", path: ["voices", 0, "servers"], value: ["notes"] }], "the client's voice is left alone");
  assert.throws(() => planOps({ tenant, config: { ...config, voices: [config.voices[1]] } }, { ops: [{ op: "append", path: ["servers"], value }] }, "ann@example.com"), (err) => err.code === "no_voice" && err.status === 422);
  assert.throws(() => planOps({ tenant, config }, { ops: [] }, "ann@example.com"), (err) => err.status === 422);
});

test("planOps: removing one of their own unmounts it from every voice that has it, and an index is judged against what the earlier operations left", () => {
  const tenant = { access: { owner: "sam@example.com" } };
  const mine = (name) => server(name, `https://${name}.example.com/mcp`, { owner: "ann@example.com" });
  const config = { servers: [mine("a"), { name: "shared" }, mine("b")], voices: [{ id: "chat", servers: ["a", "shared", "b"] }, { id: "other", servers: ["b"] }] };
  const ops = planOps({ tenant, config }, { ops: [{ op: "unset", path: ["servers", 0] }, { op: "unset", path: ["servers", 1] }] }, "ann@example.com");
  // After the first removal `shared` is at 0 and `b` at 1: the second is b's, and `shared` was never touched.
  assert.deepEqual(ops.slice(2), [{ op: "set", path: ["voices", 0, "servers"], value: ["shared"] }, { op: "set", path: ["voices", 1, "servers"], value: [] }]);
  assert.throws(() => planOps({ tenant, config }, { ops: [{ op: "unset", path: ["servers", 1] }] }, "ann@example.com"), (err) => err.status === 403);
});

test("planOps: the owner picks the voices of a connector of theirs, a client's included, and a voice that loses it loses its eager tools, deny and keep", () => {
  const tenant = { access: { owner: "sam@example.com" }, roles: [{ name: "Adders", members: ["ann@example.com"], voices: ["chat", "acme"], capabilities: {} }] };
  const mine = server("notes", "https://notes.example.com/mcp", { owner: "ann@example.com" });
  const config = {
    servers: [mine, { name: "mem" }, { name: "web" }],
    voices: [
      { id: "chat", servers: ["web", "notes"], eager: ["search_mcp_web", "find_mcp_notes"], deny: { notes: ["drop"] }, keep: {} },
      { id: "acme", servers: ["mem"], client: "acme" },
      { id: "boss", servers: ["web"] },
    ],
  };
  const ops = planOps({ tenant, config }, { ops: [{ op: "set", path: ["mounts", "notes"], value: ["acme"] }] }, "ann@example.com");
  assert.deepEqual(ops, [
    { op: "set", path: ["voices", 0, "servers"], value: ["web"] },
    { op: "set", path: ["voices", 0, "eager"], value: ["search_mcp_web"] },
    { op: "unset", path: ["voices", 0, "deny", "notes"] },
    { op: "set", path: ["voices", 1, "servers"], value: ["mem", "notes"] },
  ]);
  // A voice the person may not use, nobody, another person's connector, or a mount of a connector the change removes: refused.
  const refusedWith = (request, status) => assert.throws(() => planOps({ tenant, config }, request, "ann@example.com"), (err) => err.status === status);
  refusedWith({ ops: [{ op: "set", path: ["mounts", "notes"], value: ["boss"] }] }, 403);
  refusedWith({ ops: [{ op: "set", path: ["mounts", "notes"], value: [] }] }, 422);
  refusedWith({ ops: [{ op: "set", path: ["mounts", "web"], value: ["chat"] }] }, 403);
  refusedWith({ ops: [{ op: "unset", path: ["servers", 0] }, { op: "set", path: ["mounts", "notes"], value: ["chat"] }] }, 403);
});

test("the view names the voices a person's connector is on, among the ones they may use, and the same voices are no change", async (t) => {
  const s = await make(t);
  await s.settings.connections.change(ANN, keyedAdding(await s.revision(ANN), "crm"));
  const view = await s.settings.connections.view(ANN);
  assert.deepEqual(view.mounts, { crm: ["chat"] });
  assert.deepEqual(view.voices.map((voice) => voice.id), ["chat"], "only the voices the person may use");
  const moved = await s.settings.connections.change(ANN, { ops: [{ op: "set", path: ["mounts", "crm"], value: ["chat"] }], expectedRevision: view.revision });
  assert.equal(moved.unchanged, true, "the same voices are no change");
});

test("a person's own change may take their connector's eager tools, deny and keep off a voice, and nothing of anyone else's", () => {
  const mine = server("notes", "https://notes.example.com/mcp", { owner: "ann@example.com" });
  const before = { servers: [mine, { name: "web" }], voices: [{ id: "chat", servers: ["web", "notes"], eager: ["search_mcp_web", "find_mcp_notes"], deny: { notes: ["drop"], web: ["x"] } }] };
  const after = { servers: [mine, { name: "web" }], voices: [{ id: "chat", servers: ["web"], eager: ["search_mcp_web"], deny: { web: ["x"] } }] };
  assert.deepEqual(personalVerdict(before, after, "ann@example.com", catalog).problems, []);
  const theirs = structuredClone(after);
  theirs.voices[0].eager = [];
  assert.equal(personalVerdict(before, theirs, "ann@example.com", catalog).problems.length, 1, "the web connector's eager tool is not theirs to drop");
});
