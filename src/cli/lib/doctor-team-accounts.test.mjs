// What the doctor says of the accounts that are only in a team.
import assert from "node:assert/strict";
import test from "node:test";
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";
import { checkTeamAccounts } from "./doctor-team-accounts.mjs";

const tenant = { id: "homebase", features: { settings: true }, servers: [] };
const PERSON = { role: "PERSON" };

test("counts them, and warns where they have nowhere to add a key", async () => {
  assert.deepEqual(await checkTeamAccounts(tenant, { accounts: [{ role: "USER" }] }), { name: "team-accounts", status: "pass", reason: "no account is only in a team" });
  assert.deepEqual(await checkTeamAccounts(tenant, { accounts: [PERSON, PERSON, { role: "ADMIN" }] }), { name: "team-accounts", status: "pass", reason: "2 accounts are only in a team" });
  const without = await checkTeamAccounts({ ...tenant, features: {} }, { accounts: [PERSON] });
  assert.equal(without.status, "warn");
  assert.match(without.reason, /features\.settings/);
});

test("fails for a server that keeps records and answers somebody outside", async () => {
  testIdentity("homebase");
  const pages = { name: "pages", auth: { kind: "header" }, healthcheck: { tool: "list" }, transport: { kind: "streamable-http", url: "http://127.0.0.1:1/mcp" } };
  const asked = (pass) => checkTeamAccounts({ ...tenant, servers: [pages] }, { accounts: [PERSON], headers: () => ({ headers: { [IDENTITY_HEADER]: "v2.owner" } }), probe: async ({ headers }) => ({ pass: pass(headers[IDENTITY_HEADER]) }) });
  assert.deepEqual(await asked((identity) => !identity.startsWith("v3.")), { name: "team-accounts", status: "pass", reason: "1 account is only in a team; 1 server that keeps records refused them" });
  const open = await asked(() => true);
  assert.equal(open.status, "fail");
  assert.match(open.reason, /pages answers an identity of somebody outside/);
});
