import assert from "node:assert/strict";
import { test } from "node:test";
import { helperTools, withBrowserHelpers } from "./browser-helpers.mjs";
import { voiceSharing } from "./voice-sharing.mjs";

const voice = (id, extra = {}) => ({ id, label: id, description: id, model: "p/big", servers: [], deny: {}, keep: {}, eager: [], ...extra });
const tenant = (extra = {}) => ({
  locale: { default: "en" },
  features: {},
  models: { routing: { browserAgent: "p/fast" } },
  access: { member: { voices: ["chat"] } },
  roles: [{ name: "Ops", voices: ["ops"] }],
  voices: [
    voice("chat", { subagents: { childVoices: ["ops"], allowSelf: true } }),
    voice("ops", { servers: ["memory", "browser-acme", "workspace"], deny: { memory: ["x"], "browser-acme": ["y"] }, eager: ["recall_mcp_memory", "take_snapshot_mcp_browser-acme"] }),
  ],
  ...extra,
});

test("a voice with a browser gets a helper with that browser's tools only, on the browser model", () => {
  const [, ops, helper] = withBrowserHelpers(tenant()).voices;
  assert.deepEqual(ops.subagents, { allowSelf: false, childVoices: ["ops-browser"] });
  assert.equal(helper.helperOf, "ops");
  assert.equal(helper.model, "p/fast");
  assert.deepEqual(helper.servers, ["browser-acme", "workspace"]);
  assert.deepEqual(helper.deny, { "browser-acme": ["y"] });
  assert.deepEqual(helper.eager, ["take_snapshot_mcp_browser-acme"]);
  assert.deepEqual(helperTools(helper, ["workspace_read_mcp_workspace", "workspace_run_mcp_workspace"]), ["workspace_read_mcp_workspace"]);
});

test("a helper is shared with exactly who holds its voice", () => {
  const expanded = withBrowserHelpers(tenant());
  assert.deepEqual(voiceSharing(expanded, "ops-browser"), voiceSharing(expanded, "ops"));
});

test("the switch turns helpers off", () => {
  const off = tenant({ features: { browserHelper: false } });
  assert.equal(withBrowserHelpers(off), off);
});
