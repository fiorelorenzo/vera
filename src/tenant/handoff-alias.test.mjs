import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseTenantText } from "./tenant.mjs";
import { MOVED_HANDOFF_TOOLS } from "./handoff-alias.mjs";
import { HANDOFF_TOOL_NAMES } from "../services/escalation/handoff-tools.mjs";
import { autoEagerKeys } from "./auto-eager.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "tenant.homebase.fixture.yaml");
const ESCALATION = { name: "escalation", transport: { kind: "streamable-http", url: "http://127.0.0.1:8321/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "sam" };

/** The fixture with the chat voice written the way a file from before the move writes it, and `edit` applied. */
function load(edit = () => {}) {
  const raw = parseYaml(readFileSync(FIXTURE, "utf8"));
  const chat = raw.voices.find((v) => v.id === "chat");
  chat.eager.push(...MOVED_HANDOFF_TOOLS.map((tool) => `${tool}_mcp_dispatch`), "other_tool_mcp_dispatch");
  edit(raw, chat);
  return parseTenantText(stringifyYaml(raw), "fixture");
}
const chatOf = (tenant) => tenant.voices.find((v) => v.id === "chat");

test("the aliased names are the tools the escalation service serves", () => {
  assert.deepEqual([...MOVED_HANDOFF_TOOLS].sort(), [...HANDOFF_TOOL_NAMES].sort());
});

test("a tenant with no escalation server is read as before: the dispatch keys stand and nothing is mounted for it", () => {
  const chat = chatOf(load());
  assert.ok(chat.eager.includes("request_handoff_mcp_dispatch"));
  assert.equal(chat.servers.includes("escalation"), false);
  assert.deepEqual(chat.deny.dispatch, []);
});

test("with an escalation server, a voice that mounts dispatch mounts it too and its old eager keys name the new server", () => {
  const chat = chatOf(load((raw) => raw.servers.push(structuredClone(ESCALATION))));
  assert.ok(chat.servers.includes("escalation"));
  for (const tool of MOVED_HANDOFF_TOOLS) {
    assert.ok(chat.eager.includes(`${tool}_mcp_escalation`), tool);
    assert.equal(chat.eager.includes(`${tool}_mcp_dispatch`), false, `${tool}: no key of the old server is left`);
  }
  assert.ok(chat.eager.includes("other_tool_mcp_dispatch"), "a tool that did not move keeps its key");
  assert.deepEqual([...chat.deny.dispatch].sort(), [...MOVED_HANDOFF_TOOLS].sort(), "the voice is not offered the same tools from both servers");
});

test("a voice's denials, allowlist and the dispatch server's approval rules follow the tools to the new server", () => {
  const tenant = load((raw, chat) => {
    raw.servers.push(structuredClone(ESCALATION));
    chat.deny.dispatch = ["end_handoff", "other_tool"];
    raw.servers.find((s) => s.name === "dispatch").approval = { ask: ["request_handoff"], deny: [] };
  });
  const chat = chatOf(tenant);
  assert.deepEqual(chat.deny.escalation, ["end_handoff"], "what the voice denied is denied on the new server");
  assert.ok(chat.deny.dispatch.includes("other_tool") && MOVED_HANDOFF_TOOLS.every((tool) => chat.deny.dispatch.includes(tool)));
  assert.deepEqual(tenant.servers.find((s) => s.name === "escalation").approval.ask, ["request_handoff"], "an approval rule on a moved tool is asked on the new server too");
});

test("an allowlist on dispatch hands the moved keys to the new server and keeps the rest", () => {
  const chat = chatOf(load((raw, voice) => {
    raw.servers.push(structuredClone(ESCALATION));
    voice.keep.dispatch = ["request_handoff_mcp_dispatch", "other_tool_mcp_dispatch"];
  }));
  assert.deepEqual([chat.keep.dispatch, chat.keep.escalation], [["other_tool_mcp_dispatch"], ["request_handoff_mcp_escalation"]]);
});

test("a voice with a browser mount is told its profiles by the escalation server, and the rendered file gives that server the head's key and signed identity", () => {
  const tenant = load((raw) => raw.servers.push(structuredClone(ESCALATION)));
  assert.deepEqual(autoEagerKeys(chatOf(tenant)), ["list_browser_profiles_mcp_escalation"]);
  const rendered = parseYaml(renderLibrechat(tenant)).mcpServers.escalation;
  assert.equal(rendered.url, "http://127.0.0.1:8321/mcp");
  assert.equal(rendered.headers.Authorization, "Bearer ${BROWSER_GATE_KEY}");
  assert.ok(rendered.headers["x-vera-identity"].includes("escalation"), "signed for the escalation service");
  assert.equal(rendered.requiresOAuth, false);
});
