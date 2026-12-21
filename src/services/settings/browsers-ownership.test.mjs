// Who a browser profile belongs to and which voices use it, changed through the Settings service over the homebase fixture: the tenant file's
// half (the mount's owner, the voices' `servers`, a generated mount) goes through the real change path (schema, render, commit, job, audit), the record's half
// (purpose, a made profile's owner) is the browsers module's own. The adapter is a fake registry; nothing here starts a browser.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { planProfile, tokenRefOf } from "./browser-mounts.mjs";
import { createBrowsers, peopleOf } from "./browsers.mjs";
import { ChangeError } from "./changes.mjs";
import { makeSettings } from "./test-support.mjs";

const SAM = { email: "sam@example.com", name: "Sam", userId: "u-sam" };
const ED = { email: "ed@example.com", name: "Ed", userId: "u-ed" };
const ALICE = { email: "alice@example.com", name: "Alice", userId: "u-alice" };
const BOB = { email: "bob@example.com", name: "Bob", userId: "u-bob" };
const READER = { email: "reader@example.com", name: "Rae", userId: "u-rae" };

const ROLES = `
roles:
  - name: editors
    capabilities: {}
    members: [ed@example.com]
    grants: [settings.read, settings.write]
  - name: team
    capabilities: {}
    members: [alice@example.com, bob@example.com]
    grants: [settings.read, browser.use]
    voices: [studio]
  - name: readers
    capabilities: {}
    members: [reader@example.com]
    grants: [settings.read]
`;

const registryProfile = (name, slot, extra = {}) => ({ name, up: false, cdpUrl: `http://127.0.0.1:939${slot}`, slot, purpose: `${name} operator notes`, services: [], pinned: false, ...extra });

function fakeAdapter() {
  const adapter = {
    profiles: [registryProfile("main", 1), registryProfile("studio", 4), registryProfile("elsewhere", 7)],
    async list() {
      return { profiles: adapter.profiles.map((p) => ({ ...p })) };
    },
    // The container browsers derive each profile's bearer from the installation's master secret (`harness-container`'s `token`).
    async token() {
      return "t".repeat(64);
    },
    async create({ name, purpose }) {
      adapter.profiles.push(registryProfile(name, adapter.profiles.length + 2, { purpose }));
      return { name, cdpUrl: "http://127.0.0.1:9399" };
    },
  };
  return adapter;
}

async function setup(t, { challengeCounts } = {}) {
  const adapter = fakeAdapter();
  const s = await makeSettings({ ...(challengeCounts ? { challengeCounts } : {}), can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), browserProfilesFor: () => adapter, tenantText: (text) => `${text}${ROLES}` });
  t.after(s.cleanup);
  const config = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const git = (...args) => execFileSync("git", ["-C", s.dir, ...args], { encoding: "utf8" });
  const entries = (action) => s.audit.list({ limit: 200 }).filter((e) => e.action === action);
  const voice = (id) => config().voices.find((v) => v.id === id);
  const mount = (name) => config().servers.find((server) => server.name === name);
  return { s, adapter, config, git, entries, voice, mount, browsers: s.settings.browsers };
}

const reject = async (promise, { status, code }) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ChangeError, String(err?.stack ?? err));
    assert.equal(err.status, status, `${err.code}: ${err.message}`);
    assert.equal(err.code, code);
    return true;
  });
};

// ---- a profile of the tenant file -------------------------------------------------------------------------------------------

test("an administrator gives an operator's profile to somebody and chooses its voices: the tenant diff is the mount's owner and the voices' lists, committed as them, audited", async (t) => {
  const { s, git, entries, voice, mount, browsers, config } = await setup(t);
  const servers = config().servers.length;
  const before = await browsers.list(ED);
  const studio = before.profiles.find((p) => p.name === "studio");
  assert.deepEqual([studio.kind, studio.owner, studio.voices, studio.purpose], ["operator", "sam@example.com", ["studio"], null]);

  const out = await browsers.update(ED, "studio", { owner: "Alice@Example.com", voices: ["studio", "chat"] });
  assert.equal(out.profile.owner, "alice@example.com");
  assert.deepEqual(out.profile.voices, ["chat", "studio"], "in the order the installation lists its voices");
  assert.equal(mount("browser-studio").owner, "alice@example.com");
  assert.deepEqual(voice("chat").servers.at(-1), "browser-studio");
  assert.match(out.change.commit, /^[0-9a-f]{7,}$/);

  // The diff is exactly the owner and the one list that moved.
  const patch = git("show", "--format=", out.change.commit);
  const changed = patch.split("\n").filter((line) => /^[+-][^+-]/.test(line)).map((line) => line[0] + line.slice(1).trim());
  assert.ok(changed.includes("-owner: sam@example.com") && changed.includes("+owner: alice@example.com") && changed.includes("+- browser-studio"), changed.join(" | "));
  assert.equal(changed.length, 3, changed.join(" | "));
  assert.equal(git("log", "-1", "--format=%an|%ae", out.change.commit).trim(), "Ed|ed@example.com");
  assert.match(git("log", "-1", "--format=%B", out.change.commit), /Settings-Fields: .*servers\[\d+\]\.owner.*voices\[\d+\]\.servers/);

  // The audit trail: the tenant change (the service's own) and the browsers' record of what the caller asked.
  const mounted = entries("browser.mount");
  assert.deepEqual(mounted.map((e) => [e.outcome, e.actor?.email ?? e.actor]), [["ok", "ed@example.com"]]);
  assert.equal(mounted[0].target, out.change.commit);
  const updated = entries("browser.update");
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0].detail, { fields: ["owner", "voices"], owner: { from: "sam@example.com", to: "alice@example.com" }, voices: { added: ["chat"], removed: [] }, commit: out.change.commit, job: out.change.job });
  await s.jobs.idle();
  assert.equal(s.jobs.get(out.change.job).status, "done");

  // The new owner now manages it, the old one no longer holds it as theirs; the unchanged rest of the configuration is untouched.
  assert.deepEqual((await browsers.list(ALICE)).profiles.map((p) => p.name), ["studio"]);
  assert.equal(mount("browser").owner, "sam@example.com");
  assert.equal(config().servers.length, servers);
});

test("a voice taken off an operator's profile leaves nothing of it behind in that voice; the last voice stays, the mount being the operator's", async (t) => {
  const { voice, mount, browsers, entries } = await setup(t);
  const out = await browsers.update(ED, "studio", { voices: ["chat"] });
  assert.deepEqual(out.profile.voices, ["chat"]);
  assert.deepEqual(voice("studio").servers, []);
  assert.equal(voice("studio").deny?.["browser-studio"], undefined, "the voice's deny list for it goes");
  assert.ok(!(voice("studio").eager ?? []).some((key) => key.endsWith("_mcp_browser-studio")), "so do its eager tools");
  assert.deepEqual(entries("browser.update")[0].detail.voices, { added: ["chat"], removed: ["studio"] });
  await reject(browsers.update(ED, "studio", { voices: [] }), { status: 422, code: "no_voice" });
  assert.ok(mount("browser-studio"), "the tenant file's mount is the operator's: it stays");
});

test("owner and voices: nothing changes when nothing differs, and no commit is made", async (t) => {
  const { s, browsers, entries } = await setup(t);
  const head = await s.store.head();
  const out = await browsers.update(ED, "studio", { owner: "sam@example.com", voices: ["studio"] });
  assert.equal(out.change, null);
  assert.equal(await s.store.head(), head);
  assert.equal(entries("browser.mount").length, 0);
  assert.deepEqual(entries("browser.update")[0].detail, { fields: ["owner", "voices"], voices: { added: [], removed: [] } });
});

// ---- a profile made here ----------------------------------------------------------------------------------------------------

test("a person's own profile: voices among the ones they may use generate its mount, none take it away, the purpose is theirs to write", async (t) => {
  const { s, adapter, voice, mount, config, browsers, entries } = await setup(t);
  const servers = config().servers.length;
  const made = await browsers.create(ALICE, { name: "alice-made", purpose: "Alice's inbox" });
  assert.equal(made.purpose, "Alice's inbox");
  assert.equal(made.kind, "made");

  const out = await browsers.update(ALICE, "alice-made", { voices: ["studio"], purpose: "  Support\ninbox  " });
  assert.equal(out.profile.purpose, "Support inbox");
  assert.deepEqual(out.profile.voices, ["studio"]);
  assert.equal(out.profile.mounted, true);
  assert.equal(out.profile.removable, false, "a mounted profile is removed after its voices let go of it");
  // The mount has the shape of the tenant's other browser mounts, with this profile's own name, owner, identity and address.
  const generated = mount("browser-alice-made");
  assert.equal(generated.owner, "alice@example.com");
  assert.equal(generated.identity, "alice-made");
  assert.equal(generated.transport.args.at(generated.transport.args.indexOf("--browserUrl") + 1), adapter.profiles.at(-1).cdpUrl);
  assert.deepEqual({ ...generated, name: undefined, owner: undefined, identity: undefined, transport: undefined }, { ...mount("browser"), name: undefined, owner: undefined, identity: undefined, transport: undefined });
  assert.ok(voice("studio").servers.includes("browser-alice-made"));
  assert.deepEqual(entries("browser.update").map((e) => e.actor.email), ["alice@example.com"]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.state, "browser-profiles.json"), "utf8"))["alice-made"].purpose, "Support inbox");

  // Another voice she may not use is refused, and nothing is written.
  const head = await s.store.head();
  await reject(browsers.update(ALICE, "alice-made", { voices: ["studio", "chat"] }), { status: 403, code: "forbidden" });
  assert.equal(await s.store.head(), head);
  assert.equal(entries("browser.update").filter((e) => e.outcome === "denied").length, 1);

  // Letting go of the last voice takes the generated mount away with it.
  const gone = await browsers.update(ALICE, "alice-made", { voices: [] });
  assert.equal(gone.profile.mounted, false);
  assert.equal(gone.profile.removable, true);
  assert.equal(mount("browser-alice-made"), undefined);
  assert.ok(!voice("studio").servers.includes("browser-alice-made"));
  assert.equal(config().servers.length, servers);
});

test("a made profile given to somebody else by an administrator carries its generated mount's owner with it", async (t) => {
  const { adapter, mount, browsers } = await setup(t);
  await browsers.create(ALICE, { name: "alice-made" });
  await browsers.update(ALICE, "alice-made", { voices: ["studio"] });
  const out = await browsers.update(ED, "alice-made", { owner: "bob@example.com" });
  assert.equal(out.profile.owner, "bob@example.com");
  assert.equal(mount("browser-alice-made").owner, "bob@example.com");
  assert.deepEqual((await browsers.list(BOB)).profiles.map((p) => p.name), ["alice-made"]);
  assert.deepEqual((await browsers.list(ALICE)).profiles, []);
  assert.equal(adapter.profiles.length, 4);
  // Without a mount, giving it away is the record alone.
  await browsers.create(ALICE, { name: "plain" });
  const plain = await browsers.update(ED, "plain", { owner: "bob@example.com" });
  assert.equal(plain.change, null);
  assert.equal(plain.profile.owner, "bob@example.com");
});

// ---- refusals ---------------------------------------------------------------------------------------------------------------

test("giving a profile away is settings.write's: the owner may not, and a stranger to the installation is no owner", async (t) => {
  const { s, browsers, entries, mount } = await setup(t);
  await browsers.create(ALICE, { name: "alice-made" });
  const head = await s.store.head();
  await reject(browsers.update(ALICE, "alice-made", { owner: "bob@example.com" }), { status: 403, code: "forbidden" });
  assert.deepEqual(entries("browser.update").map((e) => [e.outcome, e.detail.capability]), [["denied", "settings.write"]]);
  await reject(browsers.update(ED, "alice-made", { owner: "stranger@example.com" }), { status: 422, code: "unknown_person" });
  await reject(browsers.update(ED, "alice-made", { owner: "not an email" }), { status: 422, code: "invalid" });
  await reject(browsers.update(ED, "studio", { owner: "stranger@example.com" }), { status: 422, code: "unknown_person" });
  assert.equal(mount("browser-studio").owner, "sam@example.com");
  assert.equal(await s.store.head(), head, "no refusal committed anything");
  // Naming oneself as the owner of what is already theirs is not giving it away.
  const same = await browsers.update(ALICE, "alice-made", { owner: "ALICE@example.com", purpose: "mine" });
  assert.equal(same.profile.owner, "alice@example.com");
});

test("who may ask at all: a profile that is not theirs is the usual 404, a reader or somebody with no role the usual 403, and each is audited", async (t) => {
  const { browsers, entries } = await setup(t);
  await browsers.create(ALICE, { name: "alice-made" });
  await reject(browsers.update(BOB, "alice-made", { purpose: "mine now" }), { status: 404, code: "not_found" });
  await reject(browsers.update(BOB, "elsewhere", { purpose: "x" }), { status: 404, code: "not_found" });
  await reject(browsers.update(BOB, "Bad Name", { purpose: "x" }), { status: 404, code: "not_found" });
  await reject(browsers.update(READER, "alice-made", { purpose: "x" }), { status: 403, code: "forbidden" });
  await reject(browsers.update({ email: "nobody@example.com" }, "alice-made", { purpose: "x" }), { status: 403, code: "forbidden" });
  assert.deepEqual(entries("browser.update").map((e) => e.outcome), ["denied", "denied", "denied", "denied", "denied"]);
});

test("a request that is not shaped right is a 422 with a code and nothing is changed", async (t) => {
  const { s, browsers, entries } = await setup(t);
  await browsers.create(ALICE, { name: "alice-made" });
  const head = await s.store.head();
  for (const body of [{}, { voices: "studio" }, { voices: [7] }, { voices: ["studio"], purpose: 7 }, { purpose: ["x"] }, { owner: 5 }, { label: 3, purpose: "x" }, { voices: Array(60).fill("studio") }]) {
    await reject(browsers.update(ALICE, "alice-made", body), { status: 422, code: "invalid" });
  }
  await reject(browsers.update(ED, "alice-made", { voices: ["no-such-voice"] }), { status: 422, code: "invalid" });
  assert.equal(await s.store.head(), head);
  assert.ok(entries("browser.update").every((e) => e.outcome === "refused" && typeof e.detail.code === "string"));
});

test("a change the configuration refuses is refused whole: the record is not touched either, and the refusal is audited", async (t) => {
  const { s, adapter, browsers, entries } = await setup(t);
  await browsers.create(ALICE, { name: "alice-made" });
  const file = join(s.dir, "tenant.yaml");
  const refused = new ChangeError("the connector is refused", { code: "invalid", status: 422 });
  const stub = createBrowsers({
    file: join(s.state, "browser-profiles.json"),
    audit: s.audit,
    tenantNow: async () => parseTenantText(readFileSync(file, "utf8")),
    current: async () => ({ config: parseYaml(readFileSync(file, "utf8")) }),
    change: async () => {
      throw refused;
    },
    can: realCan,
    adapterFor: async () => adapter,
  });
  await assert.rejects(() => stub.update(ALICE, "alice-made", { voices: ["studio"], purpose: "wanted" }), refused);
  assert.equal((await browsers.list(ALICE)).profiles.find((p) => p.name === "alice-made").purpose, null);
  assert.deepEqual(entries("browser.update").map((e) => [e.outcome, e.detail.code]), [["refused", "invalid"]]);
});

// ---- the mount plan ---------------------------------------------------------------------------------------------------------

test("the container browsers: a generated mount carries the bearer's credential, derived by the adapter, and goes with it", () => {
  const config = {
    voices: [{ id: "chat", servers: [] }, { id: "studio", servers: [] }],
    credentials: {},
    servers: [{ name: "browser", owner: "sam@example.com", transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", "http://127.0.0.1:9412"], env: { BROWSER_TOKEN: "BROWSER_MAIN_TOKEN" } }, auth: { kind: "none" } }],
  };
  const input = { config, profile: "sitter", cdpUrl: "http://127.0.0.1:9600", made: true, mount: null, owner: "sam@example.com", mayTouch: () => true };
  const noToken = planProfile({ ...input, voices: ["chat"], token: null });
  assert.equal(noToken.problem.code, "token_unavailable", "never a mount whose bearer nobody can supply");
  const plan = planProfile({ ...input, voices: ["chat"], token: "t".repeat(64) });
  assert.equal(plan.problem, null);
  const ref = tokenRefOf("sitter");
  assert.equal(ref, "CONN_BROWSER_SITTER_TOKEN");
  assert.deepEqual(plan.credentials, [{ ref, action: "set", value: "t".repeat(64) }]);
  const appended = plan.ops.find((op) => op.op === "append");
  assert.deepEqual(appended.value.transport.env, { BROWSER_TOKEN: ref });
  assert.equal(appended.value.name, "browser-sitter");
  assert.ok(plan.ops.some((op) => op.op === "set" && op.path[2] === "servers" && op.value[0] === "browser-sitter"));

  const applied = structuredClone(config);
  applied.servers.push(appended.value);
  applied.credentials[ref] = "conn-browser-sitter.token";
  applied.voices[0].servers = ["browser-sitter"];
  const drop = planProfile({ ...input, config: applied, mount: "browser-sitter", voices: [], token: null });
  assert.deepEqual(drop.credentials, [{ ref, action: "remove" }]);
  assert.ok(drop.ops.some((op) => op.op === "unset" && op.path.join(".") === `credentials.${ref}`));
  assert.ok(drop.ops.some((op) => op.op === "unset" && op.path.join(".") === "servers.1"));
});

test("who counts as a person of the installation: its owner, its roles' members and its servers' owners, lowercase", () => {
  assert.deepEqual(peopleOf({ access: { owner: "Sam@Example.com" }, roles: [{ members: ["A@example.com"] }], servers: [{ owner: "b@example.com" }, {}] }), ["a@example.com", "b@example.com", "sam@example.com"]);
  assert.deepEqual(peopleOf(null), []);
});

test("a profile is set headed from its panel: one commit adds it to containerBrowser.headed, nothing else moves, the setting and the last 7 days' challenges show in the list, and setting it back removes the key", async (t) => {
  const { s, git, entries, config, browsers } = await setup(t, { challengeCounts: () => ({ studio: 3 }) });
  const before = await browsers.list(ED);
  assert.deepEqual(before.profiles.map((p) => [p.name, p.headed, p.challenges7d]).find(([name]) => name === "studio"), ["studio", false, 3]);
  assert.ok(before.profiles.filter((p) => p.name !== "studio").every((p) => p.challenges7d === 0));
  assert.equal(config().containerBrowser.headed, undefined);

  const out = await browsers.update(ED, "studio", { headed: true });
  assert.deepEqual(config().containerBrowser.headed, ["studio"]);
  assert.deepEqual([out.profile.headed, out.profile.challenges7d], [true, 3]);
  const changed = git("show", "--format=", out.change.commit).split("\n").filter((line) => /^[+-][^+-]/.test(line)).map((line) => line[0] + line.slice(1).trim());
  assert.ok(changed.some((line) => line.includes("studio")) && !changed.some((line) => /owner|servers|voices/.test(line)), changed.join(" | "));
  assert.deepEqual(entries("browser.update").at(-1).detail.headed, true);
  await s.jobs.idle();
  assert.equal(s.jobs.get(out.change.job).status, "done");

  // Asking for what already is makes no commit; asking for the opposite takes the key away.
  assert.equal((await browsers.update(ED, "studio", { headed: true })).change, null);
  const back = await browsers.update(ED, "studio", { headed: false });
  assert.equal(back.profile.headed, false);
  assert.equal(config().containerBrowser.headed, undefined);
});

test("headed is a switch for whoever manages the profile and a boolean: a stranger gets the usual 404, a reader the 403, a non-boolean a 422", async (t) => {
  const { browsers, config } = await setup(t);
  await reject(browsers.update(BOB, "studio", { headed: true }), { status: 404, code: "not_found" });
  await reject(browsers.update(READER, "studio", { headed: true }), { status: 403, code: "forbidden" });
  await reject(browsers.update(ED, "studio", { headed: "yes" }), { status: 422, code: "invalid" });
  assert.equal(config().containerBrowser.headed, undefined);
});
