// The Connections page's routes over HTTP: a signed-in person with neither settings.read nor settings.write reaches them, and only them.
import test from "node:test";
import assert from "node:assert/strict";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";

const KEY = "k".repeat(40);
const person = (email) => ({ email, name: email, userId: `u-${email}` });
const IDENTITIES = { ann: person("ann@example.com"), ben: person("ben@example.com"), cal: person("cal@example.com"), sam: person("sam@example.com") };

const ROLES = `
roles:
  - name: Adders
    members: [ann@example.com, ben@example.com]
    grants: [connectors.add_supported, connectors.add_custom]
    voices: [chat]
    capabilities: {}
  - name: Plain
    members: [cal@example.com]
    grants: []
    voices: [chat]
    capabilities: {}
`;

const linear = { name: "linear", transport: { kind: "streamable-http", url: "https://mcp.linear.example/mcp" }, auth: { kind: "oauth" }, chatMenu: false, timeout: 30000, identity: "homebase", approval: { ask: [], deny: [] }, writeTools: [], gateUnclassified: true, readTools: ["list_*"] };

async function start(t) {
  const withRounds = (text) => text.replace(/^features:\n/m, "features:\n  initiative: true\n");
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability), tenantText: (text) => `${withRounds(text)}\n${ROLES}` });
  const server = createServer({
    settings: s.settings,
    bearer: () => KEY,
    identify: (headers) => {
      const who = IDENTITIES[headers["x-vera-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, as = "ann" } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, "x-vera-identity": as, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  return { s, call };
}

test("a person without settings.read reaches the Connections routes and no other: the view, the change, its job, the check, the undo", async (t) => {
  const { s, call } = await start(t);
  assert.equal((await call("/v1/state")).status, 403, "Settings is closed to her");
  assert.equal((await call("/v1/connections", { as: "forged" })).status, 401);

  const view = await call("/v1/connections");
  assert.equal(view.status, 200);
  assert.deepEqual(Object.keys(view.json).sort(), ["browsers", "cannotConnect", "capabilities", "config", "connectorChecks", "credentials", "jobs", "may", "mine", "mounts", "outages", "ownKeys", "ownServices", "permissionFrom", "revision", "signIns", "toolUse", "toolWatch", "voices"]);
  assert.deepEqual(view.json.may, { supported: true, custom: true, browser: false });

  const added = await call("/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: view.json.revision } });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  await s.jobs.idle();
  assert.equal((await call(`/v1/connections/jobs/${added.json.job.id}`)).json.status, "done");
  assert.equal((await call(`/v1/connections/jobs/${added.json.job.id}`, { as: "ben" })).status, 404, "another person's job is not there");
  assert.equal((await call("/v1/jobs/" + added.json.job.id)).status, 403, "the general job route stays closed to her");

  assert.deepEqual((await call("/v1/connections")).json.mine, ["linear"]);
  assert.deepEqual((await call("/v1/connections", { as: "ben" })).json.mine, []);
  assert.deepEqual(Object.keys((await call("/v1/connections")).json.toolUse), ["linear"], "her own connectors, and no shared one");
  assert.deepEqual((await call("/v1/connections", { as: "ben" })).json.toolUse, {}, "nothing of another person's");
  assert.equal((await call("/v1/connections/checks/linear", { method: "POST", body: { ok: true, tools: 3 } })).json.check.tools, 3);
  assert.equal((await call("/v1/connections/checks/linear", { method: "POST", body: { ok: true }, as: "sam" })).status, 403, "not even the owner of the installation records a check of another person's connector");
  assert.equal((await call("/v1/connectors/linear/check", { method: "POST", body: { ok: true }, as: "ben" })).status, 404);

  const commit = (await s.store.history({ limit: 1 }))[0].id;
  assert.equal((await call("/v1/connections/undo", { method: "POST", body: { commit }, as: "ben" })).status, 404);
  assert.equal((await call("/v1/undo", { method: "POST", body: { commit }, as: "sam" })).status, 403, "the administrator's undo refuses it as well");
  assert.equal((await call("/v1/connections/undo", { method: "POST", body: { commit } })).status, 200);
  assert.deepEqual((await call("/v1/connections")).json.mine, []);

  // A route this page does not have is not one.
  assert.equal((await call("/v1/connections/nope")).status, 404);
  assert.equal((await call("/v1/connections", { method: "POST", body: {} })).status, 404);
});

test("the administrator's state names a personal connector and its owner, and nothing of it", async (t) => {
  const { call } = await start(t);
  const view = await call("/v1/connections");
  await call("/v1/connections/changes", { method: "POST", body: { ops: [{ op: "append", path: ["servers"], value: linear }], expectedRevision: view.json.revision } });
  const state = await call("/v1/state", { as: "sam" });
  assert.deepEqual(state.json.personal, [{ name: "linear", owner: "ann@example.com" }]);
  assert.equal(JSON.stringify(state.json).includes("mcp.linear.example"), false);
});
