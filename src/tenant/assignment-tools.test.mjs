import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseTenantText } from "./tenant.mjs";
import { RETIRED_ASSIGNMENT_TOOLS, liveServers } from "./assignment-tools.mjs";
import { droppedRetired } from "./retired-fields.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "tenant.homebase.fixture.yaml");

/** The fixture with its chat voice and dispatch server written the way a file from before the retirement writes them. */
function old() {
  const raw = parseYaml(readFileSync(FIXTURE, "utf8"));
  const chat = raw.voices.find((v) => v.id === "chat");
  chat.eager.push("list_runs_mcp_dispatch", "repo_task_mcp_dispatch", "run_output_mcp_dispatch", "answer_run_mcp_dispatch", "dispatch_research_mcp_dispatch", "send_to_run_mcp_dispatch", "list_repos_mcp_dispatch", "issue_mcp_dispatch");
  chat.keep.dispatch = ["list_runs_mcp_dispatch", "other_tool_mcp_dispatch"];
  chat.deny.dispatch = ["dispatch_issue", "other_tool"];
  const dispatch = raw.servers.find((s) => s.name === "dispatch");
  dispatch.approval = { ask: ["dispatch_repo_task", "other_tool"], deny: ["dispatch_send_to_run"] };
  dispatch.writeTools = ["dispatch_issue"];
  return stringifyYaml(raw);
}

const parsedOld = () => parseTenantText(old(), "tenant.yaml", { log: () => {} });

test("a tenant naming the retired assignment tools still loads and drops each name with a logged line, and keeps the rest", () => {
  const lines = [];
  const tenant = parseTenantText(old(), "tenant.yaml", { log: (line) => lines.push(line) });
  const chat = tenant.voices.find((v) => v.id === "chat");
  assert.equal(chat.eager.some((key) => key.endsWith("_mcp_dispatch")), false);
  assert.deepEqual(chat.keep.dispatch, ["other_tool_mcp_dispatch"]);
  assert.deepEqual(chat.deny.dispatch, ["other_tool"]);
  const dispatch = tenant.servers.find((s) => s.name === "dispatch");
  assert.deepEqual([dispatch.approval.ask, dispatch.approval.deny, dispatch.writeTools], [["other_tool"], [], []]);
  assert.ok(lines.length >= 13 && lines.every((line) => line.includes("is retired and ignored")), lines.join("\n"));
  assert.equal(droppedRetired(tenant).length, lines.length, "doctor reads the same list");
});

test("the dispatch server stays in the loaded tenant, at its place (Settings addresses servers by index), and is left out of everything that mounts, syncs or probes servers", () => {
  const tenant = parsedOld();
  const at = tenant.servers.findIndex((s) => s.name === "dispatch");
  assert.ok(at >= 0, "still there");
  assert.equal(parseYaml(old()).servers.findIndex((s) => s.name === "dispatch"), at, "at the index the file has");
  assert.equal(liveServers(tenant).some((s) => s.name === "dispatch"), false);
  assert.equal(liveServers(tenant).length, tenant.servers.length - 1);
  const rendered = renderLibrechat(tenant);
  assert.equal(Object.keys(parseYaml(rendered).mcpServers).includes("dispatch"), false, "no mcpServers entry");
  assert.equal(rendered.includes("127.0.0.1:8319"), false, "nothing points the head at the retired address");
});

test("no voice of a tenant that names the retired tools is mounted an assignment tool", () => {
  const rendered = renderLibrechat(parsedOld());
  for (const tool of RETIRED_ASSIGNMENT_TOOLS) assert.equal(rendered.includes(tool), false, tool);
  assert.equal(/\b(list_runs|repo_task|run_output|answer_run|send_to_run)_mcp_dispatch\b/.test(rendered), false);
});

test("a tool of another server that shares a retired name is left alone", () => {
  const raw = parseYaml(old());
  raw.servers.find((s) => s.name === "linear-homebase").writeTools = ["list_runs"];
  const tenant = parseTenantText(stringifyYaml(raw), "tenant.yaml", { log: () => {} });
  assert.deepEqual(tenant.servers.find((s) => s.name === "linear-homebase").writeTools, ["list_runs"]);
});
