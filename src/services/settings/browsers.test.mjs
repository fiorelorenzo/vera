import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { openAudit } from "./audit.mjs";
import { createBrowsers, mayCreate, mayManage, mountsOf } from "./browsers.mjs";
import { ChangeError } from "./changes.mjs";
import { injectCookies } from "../../browsers/cookie-inject.mjs";
import { startFakeChrome } from "../../browsers/fake-cdp.fixture.mjs";
import { readSession } from "../../browsers/session-read.mjs";

const SECRET = "cookie-VALUE-0123456789abcdef";
const SECRET_NAME = "sessionNAMEtoken";
const NOW = new Date("2026-10-20T10:00:00Z");
const FUTURE = Math.floor(NOW.getTime() / 1000) + 86400 * 30;

const OWNER = { email: "owner@example.com" };
const EDITOR = { email: "ed@example.com" };
const ALICE = { email: "alice@example.com" };
const BOB = { email: "bob@example.com" };
const READER = { email: "reader@example.com" };
const STRANGER = { email: "stranger@example.com" };

const mount = (name, port, owner) => ({ name, ...(owner ? { owner } : {}), transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--", "node", "chrome-devtools-mcp.js", "--browserUrl", `http://127.0.0.1:${port}`, "--no-usage-statistics"] } });

/** Alice and bob hold `browser.use` and `settings.read` as members, the editor holds `settings.write`, the reader only `settings.read`. */
const MULTI = {
  voices: [{ id: "chat", servers: ["browser", "linear"] }, { id: "research", servers: ["browser"] }, { id: "idle", servers: [] }],
  access: { owner: "owner@example.com", member: { grants: ["settings.read", "browser.use"] } },
  roles: [
    { name: "editor", members: ["ed@example.com"], grants: ["settings.read", "settings.write"] },
    { name: "reader", members: ["reader@example.com"], grants: ["settings.read"] },
  ],
  servers: [mount("browser", 9391), mount("browser-alice", 9392, "alice@example.com"), mount("browser-bob", 9393, "bob@example.com"), { name: "linear", transport: { kind: "streamable-http", url: "https://mcp.example.com" } }],
};

const registryProfile = (name, slot, extra = {}) => ({ name, up: false, cdpUrl: `http://127.0.0.1:939${slot}`, slot, purpose: `${name} purpose`, services: [], pinned: false, ...extra });

function fakeAdapter(profiles) {
  const adapter = {
    profiles,
    created: [],
    imported: [],
    busy: new Set(),
    importResult: null,
    async list() {
      return { profiles: adapter.profiles.map((p) => ({ ...p })) };
    },
    async create({ name, purpose }) {
      const slot = adapter.profiles.length + 1;
      adapter.profiles.push(registryProfile(name, slot, { purpose }));
      adapter.created.push({ name, purpose });
      return { name, cdpUrl: `http://127.0.0.1:939${slot}` };
    },
    removed: [],
    async remove({ name }) {
      if (adapter.busy.has(name)) throw Object.assign(new Error("a person is using this profile right now"), { code: "profile_busy" });
      adapter.removed.push(name);
      adapter.profiles = adapter.profiles.filter((p) => p.name !== name);
      return { name, removed: true };
    },
    async importCookies({ name, cookies }) {
      if (adapter.busy.has(name)) throw Object.assign(new Error("a person is using this profile right now"), { code: "profile_busy" });
      adapter.imported.push({ name, cookies });
      return adapter.importResult ?? { total: cookies.length, landed: cookies.length, rejectedDomains: [], domains: [{ domain: "example.com", count: cookies.length }] };
    },
  };
  return adapter;
}

function setup(t, { tenant = MULTI, profiles, adapter } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "browsers-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const audit = openAudit({ file: join(dir, "audit.jsonl"), keyFile: join(dir, "audit.key") });
  const fake = adapter ?? fakeAdapter(profiles ?? [registryProfile("main", 1), registryProfile("alice-work", 2), registryProfile("bob-work", 3), registryProfile("elsewhere", 9)]);
  const file = join(dir, "settings", "browser-profiles.json");
  const browsers = createBrowsers({ file, audit, tenantNow: async () => tenant, can: (tn, email, cap) => tn !== null && realCan(tn, email, cap), adapterFor: async () => fake, now: () => NOW });
  return { browsers, fake, audit, file, dir, entries: () => audit.list({ limit: 100 }) };
}

const cookieFile = JSON.stringify([
  { domain: ".example.com", name: SECRET_NAME, value: SECRET, path: "/", secure: true, httpOnly: true, expirationDate: FUTURE },
  { domain: "www.example.org", name: "b", value: SECRET, path: "/", secure: false, httpOnly: false },
]);
const reject = async (promise, { status, code }) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ChangeError, String(err));
    assert.equal(err.status, status, `${err.code}: ${err.message}`);
    assert.equal(err.code, code);
    return true;
  });
};

// ---- the capability rule ----------------------------------------------------------------------------------------------------

test("mayManage: settings.write holds any profile; browser.use holds one's own", () => {
  const ask = (tenant, email, owner) => mayManage({ tenant, can: realCan, email, owner });
  assert.equal(ask(MULTI, OWNER.email, null), true);
  assert.equal(ask(MULTI, EDITOR.email, "alice@example.com"), true);
  assert.equal(ask(MULTI, ALICE.email, "alice@example.com"), true);
  assert.equal(ask(MULTI, ALICE.email, "ALICE@example.com"), true, "case does not matter");
  assert.equal(ask(MULTI, ALICE.email, "bob@example.com"), false);
  assert.equal(ask(MULTI, ALICE.email, null), false, "nobody's profile is not alice's");
  assert.equal(ask(MULTI, READER.email, "reader@example.com"), false, "no browser.use");
  assert.equal(ask(MULTI, null, "alice@example.com"), false);
  assert.equal(mayCreate({ tenant: MULTI, can: realCan, email: ALICE.email }), true);
  assert.equal(mayCreate({ tenant: MULTI, can: realCan, email: READER.email }), false);
});

test("making a profile follows browsers.add: alone it is enough, browser.use and settings.write hold it, another addition does not", async (t) => {
  const tenant = {
    ...MULTI,
    roles: [
      ...MULTI.roles,
      { name: "adders", members: ["adder@example.com"], grants: ["settings.read", "browsers.add"] },
      { name: "connectors", members: ["conn@example.com"], grants: ["settings.read", "connectors.add_supported", "connectors.add_custom"] },
    ],
  };
  const { browsers, fake, entries } = setup(t, { tenant });
  const ask = (email) => mayCreate({ tenant, can: realCan, email });
  assert.deepEqual(["adder@example.com", ALICE.email, EDITOR.email, OWNER.email, "conn@example.com", READER.email].map(ask), [true, true, true, true, false, false]);
  assert.equal((await browsers.list({ email: "adder@example.com" })).canCreate, true);
  const made = await browsers.create({ email: "adder@example.com" }, { name: "adder-work" });
  assert.equal(made.owner, "adder@example.com", "what a person makes is theirs");
  assert.equal(made.canManage, true, "whoever may make a browser of their own may put their accounts in it");
  await reject(browsers.create({ email: "conn@example.com" }, { name: "conn-work" }), { status: 403, code: "forbidden" });
  assert.deepEqual(fake.created.map((c) => c.name), ["adder-work"]);
  assert.equal(entries().find((e) => e.outcome === "denied").detail.capability, "browsers.add", "the audit names the capability that was missing");
});

test("mountsOf: a profile is the debugging port a browser mount names; the owner is the server's, else the installation's, else nobody", () => {
  const mounts = mountsOf(MULTI);
  assert.deepEqual(mounts.get("9391"), { server: "browser", label: { it: "Main", en: "Main" }, owner: "owner@example.com" });
  assert.deepEqual(mounts.get("9392"), { server: "browser-alice", label: { it: "Alice", en: "Alice" }, owner: "alice@example.com" });
  assert.equal(mounts.size, 3, "a plain https connector is no browser mount");
  assert.equal(mountsOf({ servers: [mount("browser", 9391)] }).get("9391").owner, null);
  assert.equal(mountsOf({ servers: [{ name: "browser-x", transport: { kind: "stdio", args: ["--browserUrl"] } }, { name: "browser-y", transport: { kind: "stdio", args: ["--browserUrl", "nonsense"] } }] }).size, 0);
});

// ---- listing ----------------------------------------------------------------------------------------------------------------

test("an administrator lists exactly the profiles the tenant owns, shaped as the contract says, never another's on the same machine", async (t) => {
  const { browsers, fake } = setup(t);
  fake.profiles[0] = registryProfile("main", 1, { up: true, services: ["google:team@example.com", "github"] });
  fake.profiles[2] = registryProfile("bob-work", 3, { pinned: true, up: true });
  const out = await browsers.list(OWNER);
  assert.equal(out.enabled, true);
  assert.equal(out.canCreate, true);
  assert.deepEqual(out.profiles.map((p) => p.name), ["main", "alice-work", "bob-work"], "`elsewhere` has no mount and no record: not listed");
  assert.deepEqual(out.profiles[0], { name: "main", owner: "owner@example.com", mine: true, state: "up", mounted: true, voices: ["chat", "research"], createdHere: false, kind: "operator", headed: false, challenges7d: 0, purpose: null, label: null, mountLabel: { it: "Main", en: "Main" }, removable: false, accounts: [{ label: "Google (team@example.com)", host: "google.com" }, { label: "GitHub", host: "github.com" }], sites: ["google.com", "github.com"], accountsCheckedAt: null, imported: null, canManage: true });
  assert.equal(out.profiles[1].owner, "alice@example.com");
  assert.equal(out.profiles[1].mine, false);
  assert.equal(out.profiles[2].state, "signing-in", "pinned is signing-in, even while it is up");
  assert.equal(out.profiles[1].state, "down");
});

test("a profile's operator notes never reach the answer: the accounts come from the structured list, nothing from the purpose", async (t) => {
  const { browsers, fake } = setup(t);
  const notes = "Google a@example.com (verified 2026-10-06); Locize, password in agents-mcp/clients/acme/locize.secret; Meta Business id 306652544227909 (c_user+xs cookies); Banco BPM account IT60X0542811101000000123456 via https://api.example.com/v1/me";
  fake.profiles[0] = registryProfile("main", 1, { purpose: notes, services: ["google:a@example.com", "locize:acme", "bancobpm:youweb", "/etc/passwd contents", "slack:T04D28ARU81"] });
  const out = await browsers.list(OWNER);
  assert.deepEqual(out.profiles[0].accounts, [{ label: "Google (a@example.com)", host: "google.com" }, { label: "Locize", host: null }, { label: "Banco BPM", host: null }, { label: "Slack", host: null }]);
  const text = JSON.stringify(out);
  for (const leak of ["agents-mcp", "locize.secret", "306652544227909", "IT60X0542811101000000123456", "api.example.com", "c_user", "acme", "youweb", "T04D28ARU81", "passwd", "verified"]) {
    assert.ok(!text.includes(leak), `${leak} is in the answer`);
  }
  assert.equal(out.profiles[0].purpose, null, "the registry's notes are not the profile's purpose: only a line its owner wrote is");
  assert.deepEqual(out.profiles[0].sites, ["google.com"]);
});

test("a member lists only their own profile; a reader or a stranger lists nothing; both need settings.read", async (t) => {
  const { browsers } = setup(t);
  assert.deepEqual((await browsers.list(ALICE)).profiles.map((p) => [p.name, p.mine, p.canManage]), [["alice-work", true, true]]);
  assert.deepEqual((await browsers.list(BOB)).profiles.map((p) => p.name), ["bob-work"]);
  assert.deepEqual((await browsers.list(READER)).profiles, [], "settings.read without settings.write or browser.use manages nothing");
  assert.equal((await browsers.list(READER)).canCreate, false);
  assert.equal((await browsers.list(ALICE)).canCreate, true, "a member with browser.use may make their own");
  assert.deepEqual((await browsers.list(EDITOR)).profiles.map((p) => p.name), ["main", "alice-work", "bob-work"]);
  // A stranger is a member (the installation's default): they hold settings.read here and own nothing.
  assert.deepEqual((await browsers.list(STRANGER)).profiles, []);
  const noRead = setup(t, { tenant: { ...MULTI, access: { ...MULTI.access, member: { grants: ["browser.use"] } } } });
  await reject(noRead.browsers.list(STRANGER), { status: 403, code: "forbidden" });
  assert.equal(noRead.entries()[0].outcome, "denied");
});

test("a harness that answers NotEnabled is `enabled: false` with a reason, never an error; a machine with no registry too", async (t) => {
  const disabled = { async list() { return { enabled: false, reason: "this tenant's harness is none" }; } };
  const { browsers } = setup(t, { adapter: disabled });
  assert.deepEqual(await browsers.list(OWNER), { enabled: false, reason: "this tenant's harness is none", canCreate: false, profiles: [] });
  await reject(browsers.create(OWNER, { name: "fresh" }), { status: 409, code: "not_enabled" });
  const missing = setup(t, { adapter: { async list() { throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }); } } });
  const out = await missing.browsers.list(OWNER);
  assert.equal(out.enabled, false);
  assert.match(out.reason, /no browser profiles/);
  const broken = setup(t, { adapter: { async list() { throw new Error("boom"); } } });
  await assert.rejects(() => broken.browsers.list(OWNER), /boom/);
});

// ---- creating ---------------------------------------------------------------------------------------------------------------

test("create: an administrator makes a profile for themselves or for somebody; it is recorded 0600 and shows as made here", async (t) => {
  const { browsers, fake, file, entries } = setup(t);
  const made = await browsers.create(OWNER, { name: "support-inbox", purpose: "Support\ninbox" });
  assert.deepEqual(made, { name: "support-inbox", owner: "owner@example.com", mine: true, state: "down", mounted: false, voices: [], createdHere: true, kind: "made", headed: false, challenges7d: 0, purpose: "Support inbox", label: null, mountLabel: null, removable: true, accounts: [], sites: [], accountsCheckedAt: null, imported: null, canManage: true });
  assert.deepEqual(fake.created, [{ name: "support-inbox", purpose: "Support inbox" }], "one line of text reaches the harness");
  const forAlice = await browsers.create(EDITOR, { name: "alice-two", owner: "Alice@Example.com" });
  assert.equal(forAlice.owner, "alice@example.com");
  assert.equal(forAlice.mine, false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const records = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(records["support-inbox"], { owner: "owner@example.com", createdBy: "owner@example.com", createdAt: NOW.toISOString(), imports: [], purpose: "Support inbox" });
  assert.equal(records["alice-two"].createdBy, "ed@example.com");
  assert.deepEqual((await browsers.list(ALICE)).profiles.map((p) => p.name), ["alice-work", "alice-two"], "she sees the one made for her");
  const audited = entries().filter((e) => e.action === "browser.create");
  assert.deepEqual(audited.map((e) => [e.outcome, e.target]), [["ok", "alice-two"], ["ok", "support-inbox"]]);
});

test("create: a member with browser.use makes their own and the owner is forced to them", async (t) => {
  const { browsers, fake } = setup(t);
  const made = await browsers.create(ALICE, { name: "alice-extra", owner: "bob@example.com" });
  assert.equal(made.owner, "alice@example.com");
  assert.equal(made.mine, true);
  assert.equal(fake.created.length, 1);
  assert.deepEqual((await browsers.list(BOB)).profiles.map((p) => p.name), ["bob-work"], "bob does not see it");
});

test("create: taken (anywhere in the registry), bad name, bad owner, bad purpose; each audited as refused with a code", async (t) => {
  const { browsers, fake, entries } = setup(t);
  await reject(browsers.create(OWNER, { name: "elsewhere" }), { status: 409, code: "taken" });
  await reject(browsers.create(OWNER, { name: "main" }), { status: 409, code: "taken" });
  for (const name of ["Upper", "a", "1abc", "has space", "x".repeat(33), "", undefined, 5]) await reject(browsers.create(OWNER, { name }), { status: 422, code: "bad_name" });
  await reject(browsers.create(OWNER, { name: "fine-name", owner: "not an email" }), { status: 422, code: "invalid" });
  await reject(browsers.create(OWNER, { name: "fine-name", purpose: 7 }), { status: 422, code: "invalid" });
  assert.equal(fake.created.length, 0);
  const refused = entries().filter((e) => e.action === "browser.create" && e.outcome === "refused");
  assert.equal(refused.length, 12);
  assert.ok(refused.every((e) => typeof e.detail.code === "string"));
});

test("create: a harness that loses a race for the name is a 409 `taken` and leaves no record", async (t) => {
  const adapter = fakeAdapter([registryProfile("main", 1)]);
  adapter.create = async () => {
    throw Object.assign(new Error("exists"), { code: "profile_exists" });
  };
  const { browsers, file } = setup(t, { adapter });
  await reject(browsers.create(OWNER, { name: "raced" }), { status: 409, code: "taken" });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
});

test("create: a harness that cannot create (the container one) is a 409 `not_enabled` and leaves no record", async (t) => {
  const adapter = fakeAdapter([registryProfile("main", 1)]);
  adapter.create = async () => ({ enabled: false, reason: "creating a profile is not supported on the container harness" });
  const { browsers, file } = setup(t, { adapter });
  await reject(browsers.create(OWNER, { name: "fresh" }), { status: 409, code: "not_enabled" });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
});

test("create: refused with a 403 and an audit entry for anyone without settings.write or browser.use, naming no other profile", async (t) => {
  const multi = setup(t);
  await reject(multi.browsers.create(READER, { name: "fresh" }), { status: 403, code: "forbidden" });
  await reject(multi.browsers.create(READER, { name: "elsewhere" }), { status: 403, code: "forbidden" });
  const denied = multi.entries().filter((e) => e.action === "browser.create");
  assert.deepEqual(denied.map((e) => e.outcome), ["denied", "denied"]);
  assert.equal(multi.fake.created.length, 0);
});

// ---- importing --------------------------------------------------------------------------------------------------------------

test("preview: counts and domains for a profile the caller manages; no name, no value; the browser is not touched", async (t) => {
  const { browsers, fake } = setup(t);
  const out = await browsers.preview(ALICE, "alice-work", { text: cookieFile });
  assert.deepEqual(out, { format: "json", total: 2, usable: 2, expired: 0, skipped: 0, domains: [{ domain: "example.com", count: 1 }, { domain: "www.example.org", count: 1 }], problems: [] });
  assert.ok(!JSON.stringify(out).includes(SECRET) && !JSON.stringify(out).includes(SECRET_NAME));
  assert.equal(fake.imported.length, 0);
  await reject(browsers.preview(ALICE, "alice-work", { text: "" }), { status: 422, code: "bad_cookie_file" });
  await reject(browsers.preview(ALICE, "alice-work", {}), { status: 422, code: "bad_cookie_file" });
});

test("import: lands in the profile, answers with counts, records who and which domains, audits counts only", async (t) => {
  const { browsers, fake, file, audit, entries } = setup(t);
  const out = await browsers.importCookies(ALICE, "alice-work", { text: cookieFile });
  assert.deepEqual(out, { total: 2, landed: 2, rejectedDomains: [], domains: [{ domain: "example.com", count: 2 }] });
  assert.equal(fake.imported[0].name, "alice-work");
  assert.equal(fake.imported[0].cookies.length, 2);
  assert.equal(fake.imported[0].cookies[0].value, SECRET, "the harness gets the normalised cookies");
  const record = JSON.parse(readFileSync(file, "utf8"))["alice-work"];
  assert.deepEqual(record, { owner: null, createdBy: null, createdAt: null, imports: [{ at: NOW.toISOString(), by: "alice@example.com", domains: ["example.com"] }] });
  const listed = (await browsers.list(ALICE)).profiles[0];
  assert.deepEqual(listed.imported, { at: NOW.toISOString(), domains: ["example.com"] });
  assert.equal(listed.createdHere, false, "a mounted profile that was only imported into is not made here");
  const entry = entries().find((e) => e.action === "browser.import");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.target, "alice-work");
  assert.deepEqual(entry.detail, { total: 2, landed: 2, rejected: 0, domains: 1 });
  for (const text of [readFileSync(file, "utf8"), readFileSync(audit.file, "utf8"), JSON.stringify(out)]) {
    assert.ok(!text.includes(SECRET), "no value anywhere");
    assert.ok(!text.includes(SECRET_NAME), "no name anywhere");
  }
});

test("import: the browser's partial result is passed on honestly, with the rejected domains", async (t) => {
  const { browsers, fake } = setup(t);
  fake.importResult = { total: 3, landed: 1, rejectedDomains: ["lost.example.net"], domains: [{ domain: "example.com", count: 1 }] };
  assert.deepEqual(await browsers.importCookies(OWNER, "main", { text: cookieFile }), fake.importResult);
});

test("import: only the last ten imports are kept", async (t) => {
  const { browsers, file } = setup(t);
  for (let i = 0; i < 12; i++) await browsers.importCookies(OWNER, "main", { text: cookieFile });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).main.imports.length, 10);
});

test("import: a profile a person is in is a 409 `profile_busy`, audited as refused, and nothing is recorded", async (t) => {
  const { browsers, fake, file, entries } = setup(t);
  fake.busy.add("alice-work");
  await reject(browsers.importCookies(ALICE, "alice-work", { text: cookieFile }), { status: 409, code: "profile_busy" });
  assert.deepEqual(entries()[0].outcome, "refused");
  assert.deepEqual(entries()[0].detail, { code: "profile_busy" });
  assert.throws(() => readFileSync(file, "utf8"), /ENOENT/);
});

test("import: a malformed file is a 422 `bad_cookie_file`, audited as refused, and the browser is not touched", async (t) => {
  const { browsers, fake, entries } = setup(t);
  await reject(browsers.importCookies(OWNER, "main", { text: "this is not a cookie file" }), { status: 422, code: "bad_cookie_file" });
  assert.equal(fake.imported.length, 0);
  assert.deepEqual(entries()[0].detail, { code: "bad_cookie_file" });
});

test("import: a profile that is not the caller's, one nobody owns, one that does not exist and a bad name are all the same 404", async (t) => {
  const { browsers, fake, entries } = setup(t);
  for (const name of ["bob-work", "elsewhere", "no-such-profile", "Bad Name"]) {
    await reject(browsers.importCookies(ALICE, name, { text: cookieFile }), { status: 404, code: "not_found" });
    await reject(browsers.preview(ALICE, name, { text: cookieFile }), { status: 404, code: "not_found" });
  }
  await reject(browsers.importCookies(OWNER, "elsewhere", { text: cookieFile }), { status: 404, code: "not_found" });
  assert.equal(fake.imported.length, 0);
  assert.ok(entries().every((e) => e.outcome === "denied"));
});

test("import: refused with a 403 and an audit entry for a caller who may manage nothing; the profile's existence is not confirmed", async (t) => {
  const { browsers, fake, entries } = setup(t);
  await reject(browsers.importCookies(READER, "alice-work", { text: cookieFile }), { status: 403, code: "forbidden" });
  await reject(browsers.importCookies(READER, "no-such-profile", { text: cookieFile }), { status: 403, code: "forbidden" });
  await reject(browsers.preview(READER, "alice-work", { text: cookieFile }), { status: 403, code: "forbidden" });
  assert.equal(fake.imported.length, 0);
  assert.deepEqual(entries().map((e) => [e.action, e.outcome]), [["browser.import", "denied"], ["browser.import", "denied"], ["browser.import", "denied"]]);
});

test("import: a harness that cannot import answers 409 `not_enabled`", async (t) => {
  const adapter = fakeAdapter([registryProfile("main", 1)]);
  adapter.importCookies = async () => ({ enabled: false, reason: "importing cookies is not supported on the container harness" });
  const { browsers } = setup(t, { adapter });
  await reject(browsers.importCookies(OWNER, "main", { text: cookieFile }), { status: 409, code: "not_enabled" });
});

test("remove: a profile made here goes from the harness, the list and the records; the audit trail has who and not what it held", async (t) => {
  const { browsers, fake, file, entries } = setup(t);
  await browsers.create(ALICE, { name: "alice-extra" });
  await browsers.create(BOB, { name: "bob-extra" });
  assert.deepEqual(await browsers.remove(ALICE, "alice-extra"), { name: "alice-extra", removed: true });
  assert.deepEqual(fake.removed, ["alice-extra"]);
  assert.deepEqual((await browsers.list(ALICE)).profiles.map((p) => p.name), ["alice-work"]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["bob-extra"], "only her record went");
  assert.deepEqual(entries().filter((e) => e.action === "browser.remove").map((e) => [e.outcome, e.target]), [["ok", "alice-extra"]]);
  // The administrator holds every profile made here, somebody else's too.
  await browsers.remove(EDITOR, "bob-extra");
  assert.deepEqual(fake.removed, ["alice-extra", "bob-extra"]);
});

test("remove: somebody else's profile, a stranger's, a missing one and a bad name are the same 404; a reader or stranger is a 403; nothing is removed", async (t) => {
  const { browsers, fake } = setup(t);
  await browsers.create(BOB, { name: "bob-extra" });
  for (const name of ["bob-extra", "main", "ghost", "../x"]) await reject(browsers.remove(ALICE, name), { status: 404, code: "not_found" });
  for (const who of [READER]) await reject(browsers.remove(who, "bob-extra"), { status: 403, code: "forbidden" });
  assert.deepEqual(fake.removed, []);
});

test("remove: a profile a mount names is refused with the connector's name, before anything is deleted", async (t) => {
  const tenant = { ...MULTI, servers: [...MULTI.servers, mount("browser-shop", 9395, "alice@example.com")] };
  const { browsers, fake, file, entries } = setup(t, { tenant });
  await browsers.create(ALICE, { name: "shop" });
  await assert.rejects(() => browsers.remove(ALICE, "shop"), (err) => err.status === 409 && err.code === "mounted" && err.problems.some((p) => p.message === "browser-shop"));
  assert.deepEqual(fake.removed, []);
  assert.ok(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "shop"), "the record stays");
  assert.equal((await browsers.list(ALICE)).profiles.find((p) => p.name === "shop").removable, false);
  assert.deepEqual(entries().filter((e) => e.action === "browser.remove").map((e) => [e.outcome, e.detail.code]), [["refused", "mounted"]]);
});

test("remove: a profile of the tenant file (a voice's) is the operator's and is refused, for an administrator too", async (t) => {
  const { browsers, fake } = setup(t);
  assert.equal((await browsers.list(OWNER)).profiles.find((p) => p.name === "main").removable, false);
  await reject(browsers.remove(OWNER, "main"), { status: 409, code: "operators" });
  await reject(browsers.remove(ALICE, "alice-work"), { status: 409, code: "operators" });
  assert.deepEqual(fake.removed, []);
});

test("remove: a profile a person is in is a 409 `profile_busy` and keeps its record", async (t) => {
  const { browsers, fake, file } = setup(t);
  await browsers.create(ALICE, { name: "alice-extra" });
  fake.busy.add("alice-extra");
  await reject(browsers.remove(ALICE, "alice-extra"), { status: 409, code: "profile_busy" });
  assert.ok(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "alice-extra"));
});

test("an adapter error that reaches the audit trail is a code, never its message", async (t) => {
  const adapter = fakeAdapter([registryProfile("main", 1)]);
  adapter.importCookies = async () => {
    throw new Error(`could not write ${SECRET}`);
  };
  const { browsers, audit } = setup(t, { adapter });
  await assert.rejects(() => browsers.importCookies(OWNER, "main", { text: cookieFile }), /could not write/);
  assert.ok(!readFileSync(audit.file, "utf8").includes(SECRET));
});

// ---- what a profile is signed in to --------------------------------------------------------------------------------

const live = (domain, name, extra = {}) => ({ name, value: SECRET, domain, path: "/", secure: true, httpOnly: true, expires: FUTURE, ...extra });

/** A profile `main` that is up, whose browser is a fake Chrome holding `cookies`; `readSession` is the harness's own, over the real wire. */
async function withChrome(t, cookies, { pages = [] } = {}) {
  const chrome = await startFakeChrome({ pages });
  t.after(() => chrome.close());
  await injectCookies({ cdpUrl: chrome.url, cookies });
  const logs = [];
  const fake = fakeAdapter([registryProfile("main", 1, { up: true })]);
  fake.reads = 0;
  fake.readSession = async ({ name }) => {
    fake.reads += 1;
    return fake.profiles.find((p) => p.name === name)?.up ? readSession({ cdpUrl: chrome.url }) : { up: false, cookies: [], pages: [] };
  };
  const s = setup(t, { adapter: fake });
  const dir = join(s.dir, "settings");
  const withLog = createBrowsers({ file: join(dir, "browser-profiles.json"), audit: s.audit, tenantNow: async () => MULTI, can: (tn, email, cap) => tn !== null && realCan(tn, email, cap), adapterFor: async () => fake, now: () => NOW, log: (line) => logs.push(line) });
  return { ...s, browsers: withLog, chrome, fake, logs };
}

test("a profile's sign-ins are read from its browser: two known services and an unknown site show, a signed-out service does not, and no cookie value reaches the record, the audit, a log or the answer", async (t) => {
  const { browsers, file, entries, logs } = await withChrome(
    t,
    [live(".github.com", "user_session"), live(".google.com", "SAPISID"), live("app.acme-tools.io", "sessionid"), live(".linkedin.com", "_tracker", { httpOnly: false }), live(".slack.com", "d", { expires: Math.floor(NOW.getTime() / 1000) - 5 })],
    { pages: [{ url: "https://mail.google.com/mail", title: "Inbox - Team@Example.com - Gmail" }] },
  );
  await browsers.sweep();
  const out = await browsers.list(OWNER);
  assert.deepEqual(out.profiles[0].accounts, [
    { label: "Google (team@example.com)", host: "google.com", source: "detected" },
    { label: "GitHub", host: "github.com", source: "detected" },
    { label: "acme-tools.io", host: "acme-tools.io", source: "detected", unknown: true },
  ]);
  assert.equal(out.profiles[0].accountsCheckedAt, NOW.toISOString());
  const everything = [readFileSync(file, "utf8"), JSON.stringify(entries()), JSON.stringify(logs), JSON.stringify(out)].join("\n");
  assert.ok(!everything.includes(SECRET), "no cookie value anywhere");
  for (const name of ["user_session", "SAPISID", "sessionid"]) assert.ok(!everything.includes(name), `the cookie name ${name} is not kept either`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(entries().filter((e) => e.action === "browser.accounts").map((e) => e.detail), [{ signedIn: 3, added: 3, removed: 0 }]);
});

test("a sign-out drops the service on the next read, a sign-in adds it, and a read that finds nothing new audits nothing", async (t) => {
  const { browsers, chrome, entries } = await withChrome(t, [live(".github.com", "user_session"), live(".google.com", "SAPISID")]);
  await browsers.sweep();
  const labels = async () => (await browsers.list(OWNER)).profiles[0].accounts.map((a) => a.label);
  assert.deepEqual(await labels(), ["Google", "GitHub"]);
  await browsers.sweep();
  assert.equal(entries().filter((e) => e.action === "browser.accounts").length, 1, "an unchanged read is not an event");

  for (const key of [...chrome.store.keys()]) if (key.startsWith(".github.com") || key.startsWith("github.com")) chrome.store.delete(key);
  await browsers.sweep();
  assert.deepEqual(await labels(), ["Google"]);
  await injectCookies({ cdpUrl: chrome.url, cookies: [live(".notion.so", "token_v2")] });
  await browsers.sweep();
  assert.deepEqual(await labels(), ["Google", "Notion"]);
  assert.deepEqual(entries().filter((e) => e.action === "browser.accounts").map((e) => e.detail).reverse(), [{ signedIn: 2, added: 2, removed: 0 }, { signedIn: 1, added: 0, removed: 1 }, { signedIn: 2, added: 1, removed: 0 }]);
});

test("a profile that is not running is not read and keeps what it was last seen with; a service its own list names that the browser does not show stays listed", async (t) => {
  const { browsers, fake } = await withChrome(t, [live(".github.com", "user_session")]);
  await browsers.sweep();
  fake.profiles[0] = { ...fake.profiles[0], up: false, services: ["google:a@example.com"] };
  const reads = fake.reads;
  await browsers.sweep();
  assert.equal(fake.reads, reads, "a down profile is not asked");
  assert.deepEqual((await browsers.list(OWNER)).profiles[0].accounts, [{ label: "GitHub", host: "github.com", source: "detected" }, { label: "Google (a@example.com)", host: "google.com" }]);
});

test("an import reports the store it left, and the profile shows what that holds even though the import stopped the browser", async (t) => {
  const { browsers, fake } = setup(t);
  fake.importResult = { total: 2, landed: 2, rejectedDomains: [], domains: [{ domain: "github.com", count: 1 }], cookies: [{ domain: ".github.com", name: "user_session", path: "/", secure: true, httpOnly: true, expires: FUTURE }, { domain: ".linear.app", name: "linear_session", path: "/", secure: true, httpOnly: true, expires: FUTURE }] };
  await browsers.importCookies(OWNER, "main", { text: cookieFile });
  assert.deepEqual((await browsers.list(OWNER)).profiles[0].accounts.map((a) => a.label), ["GitHub", "Linear"]);
  fake.importResult = { total: 1, landed: 1, rejectedDomains: [], domains: [{ domain: "github.com", count: 1 }], cookies: [{ domain: ".github.com", name: "user_session", path: "/", secure: true, httpOnly: true, expires: FUTURE }] };
  await browsers.importCookies(OWNER, "main", { text: cookieFile });
  assert.deepEqual((await browsers.list(OWNER)).profiles[0].accounts.map((a) => a.label), ["GitHub"], "the store is the truth, not the sum of imports");
});

test("refresh reads one profile now for whoever manages it, and says so when the browser is not running; a profile that is not theirs is a 404", async (t) => {
  const { browsers, fake } = await withChrome(t, [live(".github.com", "user_session")]);
  const done = await browsers.refresh(OWNER, "main");
  assert.equal(done.checked, true);
  assert.deepEqual(done.profile.accounts.map((a) => a.label), ["GitHub"]);
  await reject(browsers.refresh(ALICE, "main"), { status: 404, code: "not_found" });
  await reject(browsers.refresh(STRANGER, "main"), { status: 404, code: "not_found" });
  fake.profiles[0] = { ...fake.profiles[0], up: false };
  assert.equal((await browsers.refresh(OWNER, "main")).checked, false);
});

test("a browser that cannot be read does not stop the others, never throws out of the timer's read, and is logged without anything it held", async (t) => {
  const { browsers, fake, logs } = await withChrome(t, [live(".github.com", "user_session")]);
  fake.readSession = async () => {
    throw new Error("the browser's cookie door answered 500");
  };
  await browsers.sweep();
  assert.equal(logs.length, 1);
  assert.match(logs[0].error, /500/);
  assert.deepEqual((await browsers.list(OWNER)).profiles[0].accounts, []);
});

// ---- a site confirmed by hand --------------------------------------------------------------------------------------

test("confirm: a site the browser could not read is kept as a note beside the verified ones, never as a detected sign-in, and a verified account is not repeated by it", async (t) => {
  const { browsers, entries } = await withChrome(t, [live(".github.com", "user_session"), live(".google.com", "SAPISID")], {
    pages: [{ url: "https://mail.google.com/mail", title: "Inbox - Team@Example.com - Gmail" }],
  });
  await browsers.sweep();
  const answer = await browsers.confirm(OWNER, "main", { host: "github.com", account: "  octo-cat  " });
  assert.deepEqual(answer.profile.accounts.filter((a) => a.host === "github.com"), [
    { label: "GitHub", host: "github.com", source: "detected" },
    { label: "github.com (octo-cat)", host: "github.com", source: "confirmed" },
  ]);
  // Google's account was read from a tab: confirming it adds nothing the list did not say.
  const again = await browsers.confirm(OWNER, "main", { host: "google.com" });
  assert.equal(again.profile.accounts.filter((a) => a.host === "google.com").length, 1);
  assert.deepEqual(entries().filter((e) => e.action === "browser.confirm").map((e) => e.outcome), ["ok", "ok"]);
});

test("confirm: a host that is not a site is a 422 and nothing is kept; a profile that is not theirs is the usual 404", async (t) => {
  const { browsers, file } = await withChrome(t, [live(".github.com", "user_session")]);
  for (const host of ["", "localhost", "not a host", "https://x.com", 7]) {
    await assert.rejects(() => browsers.confirm(OWNER, "main", { host }), (e) => e.status === 422 && e.code === "bad_site");
  }
  await assert.rejects(() => browsers.confirm(OWNER, "nobody", { host: "github.com" }), (e) => e.status === 404);
  assert.ok(!existsSync(file) || !readFileSync(file, "utf8").includes("github.com"));
});

// ---- a display name ------------------------------------------------------------------------------------------------

test("rename: the name is kept in the record, shown by the list, never makes the profile look made here, and an empty one takes it back", async (t) => {
  const tenant = { ...MULTI, servers: [{ ...mount("browser-alice", 9392, "alice@example.com"), title: { it: "Chrome di Alice", en: "Alice's Chrome" } }, ...MULTI.servers.filter((s) => s.name !== "browser-alice")] };
  const { browsers, file, entries } = setup(t, { tenant });
  const before = (await browsers.list(ALICE)).profiles[0];
  assert.equal(before.label, null);
  // The panel's name for it (`profileLabel`): the title without "Chrome" and the words that joined it, so Settings and the panel read the same.
  assert.deepEqual(before.mountLabel, { it: "Alice", en: "Alice" });
  const out = await browsers.rename(ALICE, "alice-work", { label: "  Work\u0007 browser  " });
  assert.equal(out.profile.label, "Work browser");
  assert.equal(out.profile.name, "alice-work", "the id never changes");
  assert.equal(out.profile.createdHere, false);
  assert.equal(out.profile.removable, false);
  assert.equal(JSON.parse(readFileSync(file, "utf8"))["alice-work"].label, "Work browser");
  assert.equal((await browsers.rename(ALICE, "alice-work", { label: "x".repeat(100) })).profile.label.length, 60);
  assert.equal((await browsers.rename(ALICE, "alice-work", { label: "   " })).profile.label, null);
  assert.ok(!Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "alice-work"), "an emptied record that was not made here goes");
  const audited = entries().filter((e) => e.action === "browser.rename");
  assert.deepEqual(audited.map((e) => e.outcome), ["ok", "ok", "ok"]);
  assert.ok(audited.every((e) => !JSON.stringify(e).includes("Work")));
});

test("rename: a non-string is a 422, and a profile that is not theirs is the usual 404", async (t) => {
  const { browsers } = setup(t);
  await reject(browsers.rename(ALICE, "alice-work", { label: 7 }), { status: 422, code: "invalid" });
  await reject(browsers.rename(ALICE, "bob-work", { label: "x" }), { status: 404, code: "not_found" });
});
