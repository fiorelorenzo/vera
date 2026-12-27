// Roles that add (docs/administer/multi-user.md, "Several roles"): a person listed in several rosters holds the sum of them, no role takes anything away, and `member`
// is a role one holds or not, never a floor. Each case states the rule's answer by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { accessForHead } from "./access-export.mjs";
import { accessOf, canSee, canUseConnector, canUseVoice, cannotConnect, rolesOf, sectionsOf } from "./capabilities.mjs";
import { parseTenantText } from "./tenant.mjs";
import { modelsGranted } from "../providers/model-access.mjs";
import { entryOf, granted } from "../secrets/secret-schema.mjs";
import { adminRecipients } from "../providers/usage-windows.mjs";
import { buildPlan, main } from "../render/sync-roles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ANA = "ana@example.com";
const BEN = "ben@example.com";
const SONNET = "claude/claude-sonnet-5";
const OPUS = "claude/claude-opus-5";

const role = (name, fields) => ({ name, capabilities: {}, members: [], ...fields });
const sellers = (members = [ANA]) => role("sellers", { members, grants: ["browser.use", "accounts.google"], voices: ["chat"], connectors: ["example-tracker"], sections: ["files", "artifacts"], models: [SONNET] });
const builders = (members = [ANA]) => role("builders", { members, grants: ["connectors.add_supported", "accounts.github"], voices: ["support"], connectors: ["example-notes"], sections: ["skills"], models: [OPUS], voicePicker: true });
const boss = (members = [ANA]) => role("boss", { members, admin: true });

/** The example tenant with these roles, permissions given one by one, and a member role nothing else holds. */
function text({ roles, member = {}, ...rest }) {
  const doc = parseYaml(readFileSync(join(HERE, "tenant.example.yaml"), "utf8"));
  doc.access = { owner: "owner@example.com", ownAccounts: "by-permission", member: { grants: ["sharing"], sections: ["memory"], ...member }, ...rest.access };
  doc.roles = roles;
  if (rest.features) Object.assign(doc.features, rest.features);
  return stringifyYaml(doc);
}
const load = (spec) => parseTenantText(text(spec), "tenant.yaml");

test("a person in two rosters holds what both give, implied grants included, and nothing of the member role", () => {
  const tenant = load({ roles: [sellers(), builders()] });
  const held = accessOf(tenant, ANA);
  assert.deepEqual([...held.grants].sort(), ["accounts.github", "accounts.google", "browser.use", "browsers.add", "connectors.add_supported"]);
  assert.deepEqual(["chat", "support"].map((voice) => canUseVoice(tenant, ANA, voice)), [true, true]);
  assert.deepEqual(["example-tracker", "example-notes", "example-workspace"].map((server) => canUseConnector(tenant, ANA, server)), [true, true, false]);
  assert.deepEqual([...sectionsOf(tenant, ANA)], ["skills", "files", "artifacts"]);
  assert.deepEqual([...held.models].sort(), [OPUS, SONNET]);
  assert.equal(held.voicePicker, true, "one role with the picker is enough");
  assert.deepEqual(rolesOf(tenant, ANA).names, ["sellers", "builders"]);
});

test("a list one role leaves out is everything, whatever another role narrows", () => {
  const tenant = load({ roles: [sellers(), role("open", { members: [ANA] })] });
  assert.deepEqual(["chat", "support"].map((voice) => canUseVoice(tenant, ANA, voice)), [true, true]);
  assert.equal(canUseConnector(tenant, ANA, "example-workspace"), true);
  assert.equal(canSee(tenant, ANA, "approvals"), true);
});

test("a person cannot connect only the accounts none of their roles allows", () => {
  const tenant = load({ roles: [sellers([ANA, BEN]), builders()] });
  // sellers: a browser and Google of one's own. builders: GitHub, and the supported connectors (which connect the other services).
  assert.deepEqual(cannotConnect(tenant, ANA), ["machine", "plan", "key"]);
  assert.deepEqual(cannotConnect(tenant, BEN), ["services", "whatsapp", "telegram", "machine", "plan", "github", "key"]);
});

test("an administrator's role wins wherever it stands among the person's", () => {
  const tenant = load({ roles: [sellers(), boss()] });
  assert.equal(rolesOf(tenant, ANA).kind, "admin");
  assert.deepEqual(rolesOf(tenant, ANA).names, ["boss", "sellers"]);
  assert.equal(accessOf(tenant, ANA).grants.has("users.manage"), true);
  assert.deepEqual(adminRecipients(tenant, [{ userId: "u-ana", email: ANA }]), ["u-ana"], "told of what an administrator is told of");
});

test("member is a role, held beside another only when the file says so", () => {
  const without = load({ roles: [sellers()] });
  assert.equal(accessOf(without, ANA).grants.has("sharing"), false);
  assert.equal(canSee(without, ANA, "memory"), false);

  const beside = load({ roles: [sellers()], member: { members: ["Ana@Example.com"] } });
  assert.deepEqual(rolesOf(beside, ANA).names, ["sellers", "member"]);
  assert.equal(rolesOf(beside, ANA).kind, "custom");
  assert.equal(accessOf(beside, ANA).grants.has("sharing"), true);
  assert.equal(accessOf(beside, ANA).grants.has("accounts.google"), true);
  assert.equal(canSee(beside, ANA, "memory"), true);

  const only = load({ roles: [sellers([BEN])], member: { members: [ANA] } });
  assert.equal(rolesOf(only, ANA).kind, "member");
  assert.deepEqual(rolesOf(only, ANA).names, ["member"]);
});

test("a key's grant to a role reaches whoever holds it, as a first role or a second", () => {
  const tenant = load({ roles: [sellers(), builders()], member: { members: [ANA] } });
  for (const name of ["sellers", "builders", "member"]) {
    assert.deepEqual(modelsGranted(tenant, ANA, [{ who: `role:${name}`, models: ["m"] }])?.ids, new Set(["m"]), name);
  }
  assert.equal(modelsGranted(tenant, BEN, [{ who: "role:builders", models: ["m"] }]), null);
});

test("an address written twice in one role is refused, in any case", () => {
  assert.throws(() => load({ roles: [sellers([ANA, "Ana@Example.com"])] }), /Ana@Example\.com is listed twice in \\?"sellers/);
});

test("a role's grant on a key counts only where the key names that role, so two roles never lend what neither has", () => {
  const entry = entryOf("deploy", { class: "shared", roles: ["sellers"], grants: [{ role: "builders" }] });
  for (const roles of [["sellers"], ["builders"], ["sellers", "builders"]]) assert.equal(granted(entry, { person: ANA, roles }), false, roles.join("+"));
});

test("the new keys load, and a file without them has none of them", () => {
  const written = load({ roles: [sellers()], member: { members: [ANA] }, access: { team: { name: "Acme" } }, features: { teams: true } });
  assert.equal(written.access.team.name, "Acme");
  assert.deepEqual(written.access.member.members, [ANA]);
  assert.equal(written.features.teams, true);

  const plain = load({ roles: [sellers()] });
  assert.equal("team" in plain.access, false);
  assert.equal("members" in plain.access.member, false);
  assert.equal("teams" in plain.features, false);
});

test("the head is told who holds member beside another role, only where the file says it", () => {
  assert.deepEqual(accessForHead(load({ roles: [sellers()], member: { members: ["Ana@Example.com"] } })).member.members, [ANA]);
  assert.equal("members" in accessForHead(load({ roles: [sellers()] })).member, false);
});

/** A head's admin API over `accounts` (`[{ id, email, role }]`), every role already made: enough for `sync-roles` to plan who sits where. */
async function head(t, accounts, { keepsExtraRoles = true } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://head");
    if (url.pathname === "/api/admin/extra-roles") {
      const holders = accounts.filter((account) => account.extraRoles?.length).map(({ id, email, extraRoles, stale = false }) => ({ userId: id, email, extraRoles: stale ? [] : extraRoles, stale }));
      res.writeHead(keepsExtraRoles ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(keepsExtraRoles ? { users: holders } : { error: "not found" }));
    }
    const members = /^\/api\/admin\/roles\/([^/]+)\/members$/.exec(url.pathname);
    const held = members ? accounts.filter((account) => account.role === members[1] || account.extraRoles?.includes(members[1])) : [];
    const body = members
      ? { members: held.map(({ id, email, role }) => ({ userId: id, email, ...(role !== members[1] && { extra: true }) })), total: held.length }
      : url.pathname === "/api/admin/users/search"
        ? { users: accounts.filter((account) => account.email === url.searchParams.get("q")).map(({ id, email }) => ({ id, email })) }
        : url.pathname.startsWith("/api/admin/grants/")
          ? { grants: [] }
          : { role: { permissions: {} } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("the head's one role of a person in several is the administrators', else the first of the file, and a second sync moves nobody", async (t) => {
  const accounts = [{ id: "a", email: ANA, role: null }, { id: "b", email: BEN, role: null }];
  const base = await head(t, accounts);
  const tenant = load({ roles: [sellers([ANA, BEN]), builders([BEN]), boss()] });
  const moves = async () => (await buildPlan(tenant, base, "token")).steps.filter((step) => step.action.endsWith("-member"));
  const first = await moves();
  assert.deepEqual(first.map((step) => [step.email, step.role]).sort(), [[ANA, "ADMIN"], [BEN, "sellers"]]);
  for (const step of first) accounts.find((account) => account.id === step.userId).role = step.role;
  assert.deepEqual(await moves(), []);
});

test("the other roles of a person go beside their one, are given again after a move, and are taken from who the file no longer gives them", async (t) => {
  const accounts = [
    { id: "a", email: ANA, role: "sellers" },
    { id: "b", email: BEN, role: "USER" },
    { id: "c", email: "cara@example.com", role: "USER", extraRoles: ["builders"] },
  ];
  const base = await head(t, accounts);
  const tenant = load({ roles: [sellers([ANA, BEN]), builders([BEN])], member: { members: [ANA] } });
  const extras = async () => (await buildPlan(tenant, base, "token")).steps.filter((step) => step.action === "set-extra-roles").map((step) => [step.email, step.roles]).sort();
  assert.deepEqual(await extras(), [[ANA, ["USER"]], [BEN, ["builders"]], ["cara@example.com", []]]);
  Object.assign(accounts[0], { extraRoles: ["USER"] });
  Object.assign(accounts[1], { role: "sellers", extraRoles: ["builders"] });
  delete accounts[2].extraRoles;
  assert.deepEqual(await extras(), []);
  // Stored beside another role than the one they hold now: written again.
  accounts[1].stale = true;
  assert.deepEqual(await extras(), [[BEN, ["builders"]]]);
});

test("who holds a role beside their own is neither assigned by it nor taken out of it, and the syncing account's own are left alone", async (t) => {
  const accounts = [
    { id: "a", email: ANA, role: "ADMIN" },
    { id: "b", email: BEN, role: "sellers", extraRoles: ["builders"] },
  ];
  const base = await head(t, accounts);
  const tenant = load({ roles: [sellers([ANA, BEN]), builders([BEN]), boss()] });
  const { steps, warnings } = await buildPlan(tenant, base, "token", ANA);
  assert.deepEqual(steps.filter((step) => step.action.endsWith("-member") || step.action === "set-extra-roles"), []);
  assert.match(warnings.join("\n"), new RegExp(`leaving ${ANA.replaceAll(".", "\\.")}'s other roles`));
  // Listed in builders first, they are moved there rather than taken to be in it already.
  const moved = await buildPlan(load({ roles: [builders([BEN]), sellers([ANA, BEN]), boss()] }), base, "token", ANA);
  assert.deepEqual(moved.steps.filter((step) => step.action === "assign-member").map((step) => [step.email, step.role]), [[BEN, "builders"]]);
});

test("a head that keeps one role for each account is left alone, unless the file gives someone more", async (t) => {
  const base = await head(t, [{ id: "a", email: ANA, role: "sellers" }], { keepsExtraRoles: false });
  await buildPlan(load({ roles: [sellers()] }), base, "token");
  await assert.rejects(buildPlan(load({ roles: [sellers(), builders([ANA])] }), base, "token"), /update the head first/);
});

test("the syncing account may hold another role beside the administrators'", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "roles-add-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "tenant.yaml"), text({ roles: [sellers(), boss()] }));
  writeFileSync(join(dir, "creds"), `email: ${ANA}\npass: x\n`);
  // Nothing listens there: it gets past the lockout guard and fails to sign in.
  await assert.rejects(main({ dir, credsPath: join(dir, "creds"), base: "http://127.0.0.1:1", log: () => {} }), (error) => !/would move it out of ADMIN/.test(error.message));
});
