import assert from "node:assert/strict";
import { test } from "node:test";
import { helperParent, helperTools, withHelpers } from "./helpers.mjs";
import { voiceSharing } from "./voice-sharing.mjs";

const voice = (id, extra = {}) => ({ id, label: id, description: id, model: "p/big", servers: [], deny: {}, keep: {}, eager: [], ...extra });
const mail = { name: "mail", gateUnclassified: true, readTools: ["get_*", "search"], writeTools: ["get_and_delete"], approval: { ask: [], deny: [] } };
const tenant = (extra = {}) => ({
  locale: { default: "en" },
  features: {},
  models: { routing: { browserAgent: "p/fast", readingAgent: "p/fast" } },
  access: { member: { voices: ["chat"] } },
  roles: [{ name: "Ops", voices: ["ops"] }],
  servers: [mail, { name: "notes" }, { name: "browser-acme" }, { name: "workspace" }],
  voices: [
    voice("chat", { subagents: { childVoices: ["ops"], allowSelf: true } }),
    voice("ops", { servers: ["notes", "mail", "browser-acme", "workspace"], deny: { notes: ["x"], "browser-acme": ["y"] }, eager: ["recall_mcp_notes", "take_snapshot_mcp_browser-acme"] }),
  ],
  ...extra,
});

test("a voice with a browser gets a helper with that browser's tools only, on the browser model", () => {
  const [, ops, browser] = withHelpers(tenant()).voices;
  assert.deepEqual(ops.subagents, { allowSelf: false, childVoices: ["ops-browser", "ops-reading"] });
  assert.equal(browser.helperOf, "ops");
  assert.equal(browser.model, "p/fast");
  assert.deepEqual(browser.servers, ["browser-acme", "workspace"]);
  assert.deepEqual(browser.deny, { "browser-acme": ["y"] });
  assert.deepEqual(browser.eager, ["take_snapshot_mcp_browser-acme"]);
  assert.deepEqual(helperTools(tenant(), browser, ["workspace_read_mcp_workspace", "workspace_run_mcp_workspace"]), ["workspace_read_mcp_workspace"]);
});

test("the reading helper has only the tools the tenant file classifies as reads", () => {
  const reading = withHelpers(tenant()).voices[3];
  assert.deepEqual(reading.servers, ["mail"]);
  const keys = ["get_message_mcp_mail", "search_mcp_mail", "send_mcp_mail", "get_and_delete_mcp_mail", "brand_new_mcp_mail", "sys__all__sys_mcp_mail"];
  assert.deepEqual(helperTools(tenant(), reading, keys), ["get_message_mcp_mail", "search_mcp_mail"]);
});

test("a helper is shared with exactly who holds its voice, and counts as that voice", () => {
  const expanded = withHelpers(tenant());
  assert.deepEqual(voiceSharing(expanded, "ops-browser"), voiceSharing(expanded, "ops"));
  assert.equal(helperParent("ops-reading", tenant().voices), "ops");
  assert.equal(helperParent("ops", tenant().voices), undefined);
});

test("the switches turn helpers off", () => {
  const off = tenant({ features: { browserHelper: false, readingHelper: false } });
  assert.equal(withHelpers(off), off);
});
