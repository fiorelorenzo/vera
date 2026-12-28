import assert from "node:assert/strict";
import { test } from "node:test";
import { helperParent, helperTools, withHelpers, withoutHelpers } from "./helpers.mjs";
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

test("a voice with the desktop server gets a helper with its tools and the file ones, only where desktops are on, and never for somebody else's server of that name", () => {
  const desktop = { name: "desktop", auth: { ref: "WORKSPACE_API_KEY" } };
  const own = (server, features) =>
    tenant({ features, models: { routing: { desktopAgent: "p/fast" } }, servers: [server, { name: "workspace" }], voices: [voice("ops", { servers: ["workspace", "desktop"] })] });
  const [ops, helper] = withHelpers(own(desktop, { desktop: true })).voices;
  assert.deepEqual(ops.subagents.childVoices, ["ops-desktop"]);
  assert.deepEqual([helper.model, helper.servers], ["p/fast", ["workspace", "desktop"]]);
  const keys = ["desktop_act_mcp_desktop", "workspace_read_mcp_workspace", "workspace_run_mcp_workspace"];
  assert.deepEqual(helperTools(own(desktop, { desktop: true }), helper, keys), ["desktop_act_mcp_desktop", "workspace_read_mcp_workspace"]);
  for (const other of [own(desktop, { desktop: false }), own({ name: "desktop", auth: { ref: "THEIR_KEY" } }, { desktop: true })]) assert.equal(withHelpers(other), other);
});

test("the switches turn helpers off", () => {
  const off = tenant({ features: { browserHelper: false, readingHelper: false } });
  assert.equal(withHelpers(off), off);
});

const hosted = (name, port, kind) => ({ name, transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` }, ...(kind ? { hosted: { kind } } : {}) });
const remote = (name, url) => ({ name, transport: { kind: "streamable-http", url } });

test("a mount with no classification of its own reads what the catalog says of its kind or address, never of its name", () => {
  const servers = [
    hosted("google-me", 8771, "google-workspace"),
    hosted("google-me-drive", 8771),
    remote("tracker", "https://mcp.linear.app/mcp"),
    remote("payments", "https://mcp.stripe.com/"),
    remote("linear", "https://example.com/mcp"),
  ];
  const own = tenant({ servers, voices: [voice("ops", { servers: servers.map((s) => s.name) })] });
  const reading = withHelpers(own).voices.find((v) => v.helperKind === "reading");
  assert.deepEqual(reading.servers, ["google-me", "google-me-drive", "tracker", "payments"]);
  const keys = ["search_gmail_messages_mcp_google-me", "send_gmail_message_mcp_google-me", "get_issue_mcp_tracker", "create_issue_mcp_tracker", "list_issues_mcp_linear"];
  assert.deepEqual(helperTools(own, reading, keys), ["search_gmail_messages_mcp_google-me", "get_issue_mcp_tracker"]);
});

test("a memory server never counts, and a voice with nothing else to read gets no reading helper", () => {
  const memory = { name: "team-memory", memory: "group", gateUnclassified: true, readTools: ["recall"], transport: { kind: "streamable-http", url: "http://127.0.0.1:8333/mcp/t/" } };
  const only = tenant({ servers: [memory], voices: [voice("ops", { servers: ["team-memory"] })] });
  assert.equal(withHelpers(only), only);
});

test("a server the tenant file classifies keeps its own reads over the catalog's", () => {
  const strict = { ...remote("tracker", "https://mcp.linear.app/mcp"), gateUnclassified: true, readTools: [] };
  const own = tenant({ servers: [strict], voices: [voice("ops", { servers: ["tracker"] })] });
  assert.equal(withHelpers(own), own);
});

test("a helper that came out with no tool leaves no delegation and no prompt line behind", () => {
  const expanded = withHelpers(tenant());
  const [chat, ops] = withoutHelpers(expanded, new Set(["ops-reading"])).voices;
  assert.deepEqual(ops.helpers, ["browser"]);
  assert.deepEqual(ops.subagents.childVoices, ["ops-browser"]);
  assert.equal(chat.id, "chat");
  const bare = withoutHelpers(expanded, new Set(["ops-reading", "ops-browser"]));
  assert.deepEqual(bare.voices.map((v) => v.id), ["chat", "ops"]);
  assert.equal(bare.voices[1].subagents, undefined);
  assert.equal(bare.voices[1].helpers, undefined);
});

