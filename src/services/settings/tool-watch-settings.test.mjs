// What a connector changed, as the Settings service shows it, and somebody saying they looked (`shared/tool-watch.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { dirname } from "node:path";
import { updateWatch } from "../../shared/tool-watch.mjs";
import { ADMIN, ALICE, NOBODY, READER, makeSettings } from "./test-support.mjs";

test("the state names the rules that match nothing and the new tools, and looking ends it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  // The service keeps its own records in `<state>/settings`: the watch is beside it, where the sync and the self check write it.
  const stateDir = dirname(s.state);
  const server = { name: "linear-homebase", approval: { ask: ["delete_*"], deny: [] }, writeTools: [], readTools: [], gateUnclassified: false };
  const tenant = { servers: [server], voices: [] };
  updateWatch({ stateDir, tenant, listed: { "linear-homebase": [{ name: "delete_issue" }] } });
  updateWatch({ stateDir, tenant, listed: { "linear-homebase": [{ name: "remove_issue" }] } });
  assert.deepEqual((await s.settings.state(ADMIN)).toolWatch, { "linear-homebase": { quiet: ["delete_*"], tools: ["remove_issue"] } });
  await assert.rejects(s.settings.markToolsSeen(NOBODY, "linear-homebase"), /does not hold/);
  await assert.rejects(s.settings.markToolsSeen(READER, "linear-homebase"), /does not hold settings.write/);
  assert.deepEqual(await s.settings.markToolsSeen(ADMIN, "linear-homebase"), { ok: true });
  assert.deepEqual((await s.settings.state(ADMIN)).toolWatch, {});
  await assert.rejects(s.settings.markToolsSeen(ADMIN, "no-such-connector"), /nothing to look at/);
});

test("a person's own connector is named on their Connections page alone, and is theirs to look at", async (t) => {
  const s = await makeSettings({
    tenantText: (text) => {
      const doc = parseDocument(text);
      doc.get("credentials").set("CONN_MINE", "conn-mine");
      doc.get("servers").add(doc.createNode({ name: "mine", owner: ALICE.email, transport: { kind: "streamable-http", url: "https://mcp.example.com/mine" }, auth: { kind: "header", header: "Authorization", ref: "CONN_MINE", scheme: "Bearer" }, chatMenu: false, timeout: 60000, identity: "mine", approval: { ask: ["delete_*"], deny: [] } }));
      doc.get("voices").items[0].get("servers").add("mine");
      return String(doc);
    },
  });
  t.after(s.cleanup);
  const stateDir = dirname(s.state);
  const tenant = { servers: [{ name: "mine", approval: { ask: ["delete_*"], deny: [] }, writeTools: [], readTools: [], gateUnclassified: false }], voices: [] };
  updateWatch({ stateDir, tenant, listed: { mine: [{ name: "delete_issue" }] } });
  updateWatch({ stateDir, tenant, listed: { mine: [{ name: "remove_issue" }] } });
  assert.deepEqual(Object.keys((await s.settings.connections.view(ALICE)).toolWatch), ["mine"]);
  assert.deepEqual((await s.settings.state(ADMIN)).toolWatch, {});
  await assert.rejects(s.settings.markToolsSeen(ADMIN, "mine"), /another person's own/);
  assert.deepEqual(await s.settings.markToolsSeen(ALICE, "mine"), { ok: true });
  assert.deepEqual((await s.settings.connections.view(ALICE)).toolWatch, {});
});
