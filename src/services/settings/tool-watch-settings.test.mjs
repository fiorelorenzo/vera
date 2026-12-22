// What a connector changed, as the Settings service shows it, and somebody saying they looked (`shared/tool-watch.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { updateWatch } from "../../shared/tool-watch.mjs";
import { ADMIN, NOBODY, makeSettings } from "./test-support.mjs";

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
  assert.deepEqual(await s.settings.markToolsSeen(ADMIN, "linear-homebase"), { ok: true });
  assert.deepEqual((await s.settings.state(ADMIN)).toolWatch, {});
  await assert.rejects(s.settings.markToolsSeen(ADMIN, "no-such-connector"), /nothing to look at/);
});
