// LOR-510: `servers[].gateUnclassified` + `readTools`. A tool nobody classified is a write on an
// opted-in server. The rendered block is judged here by the SDK's own rules, re-stated from
// `@librechat/agents`' `createToolPolicyHook.ts` (deny -> ask -> allow -> bypass -> dontAsk ->
// fallthrough ask; anchored globs where `*` is `.*` and every other metacharacter is escaped),
// against a fake mounted-tool list that includes a tool the tenant file has never heard of.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*/g, ".*") + "$");
}

function decide(policy, toolName) {
  const matches = (patterns) => (patterns ?? []).some((p) => globToRegex(p).test(toolName));
  if (matches(policy.deny)) return "deny";
  if (matches(policy.ask)) return "ask";
  if (matches(policy.allow)) return "allow";
  if (policy.mode === "bypass") return "allow";
  if (policy.mode === "dontAsk") return "deny";
  return "ask";
}

function loadFixture(file, mutate) {
  const raw = parseYaml(readFileSync(join(HERE, file), "utf8"));
  mutate?.(raw);
  const dir = mkdtempSync(join(tmpdir(), "unclassified-gate-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function toolApprovalOf(tenant) {
  return parseYaml(renderLibrechat(tenant)).endpoints.agents.toolApproval;
}

test("an unlisted tool on an opted-in server asks; declared reads, other servers and built-ins do not", () => {
  const tenant = loadFixture("tenant.homebase.fixture.yaml", (raw) => {
    const gws = raw.servers.find((s) => s.name === "gws-personal");
    gws.gateUnclassified = true;
    gws.readTools = ["search_*", "get_events"];
  });
  const policy = toolApprovalOf(tenant);

  // The server "gains" brand_new_tool: nothing in tenant.yaml names it.
  assert.equal(decide(policy, "brand_new_tool_mcp_gws-personal"), "ask");
  // A glob read stays un-gated, and so does an exact one; the longer server name is not swallowed.
  assert.equal(decide(policy, "search_gmail_messages_mcp_gws-personal"), "allow");
  assert.equal(decide(policy, "get_events_mcp_gws-personal"), "allow");
  assert.equal(decide(policy, "get_events_extra_mcp_gws-personal"), "ask");
  // A tool already named in approval.ask keeps asking, and a declared read cannot talk it open.
  assert.equal(decide(policy, "send_gmail_message_mcp_gws-personal"), "ask");
  // Every other server behaves as under bypass, including a tool no list names.
  assert.equal(decide(policy, "anything_new_mcp_dispatch"), "allow");
  assert.equal(decide(policy, "anything_new_mcp_meetings"), "allow");
  // The existing deny list still wins.
  for (const denied of tenant.servers.flatMap((s) => s.approval.deny.map((p) => `${p}_mcp_${s.name}`))) {
    assert.equal(decide(policy, denied.replace(/\*/g, "x")), "deny", denied);
  }
  // LibreChat's own tools do not pause because the endpoint left bypass.
  for (const own of ["tool_search", "subagent", "lc_transfer_to_abc", "execute_code"]) {
    assert.equal(decide(policy, own), "allow", own);
  }
  assert.ok(policy.reason.includes("{tool}"));
});

test("a tenant with no opted-in server keeps mode bypass and no allow list", () => {
  const policy = toolApprovalOf(loadFixture("tenant.example.yaml"));
  assert.equal(policy.mode, "bypass");
  assert.ok(!("allow" in policy));
});

test("homebase fixture: the group memory server opts in, so a tool it does not list as a read asks (LOR-638)", () => {
  const policy = toolApprovalOf(loadFixture("tenant.homebase.fixture.yaml"));
  assert.equal(policy.mode, "default");
  assert.equal(decide(policy, "recall_mcp_team-memory"), "allow");
  assert.equal(decide(policy, "retain_mcp_team-memory"), "ask");
  assert.equal(decide(policy, "a_future_write_tool_mcp_team-memory"), "ask");
});

test("acme fixture: a hubspot tool the file never named raises a card, a declared read does not", () => {
  const policy = toolApprovalOf(loadFixture("tenant.acme.fixture.yaml"));
  assert.equal(policy.mode, "default");
  assert.equal(decide(policy, "launch_rocket_mcp_crm-acme"), "ask");
  assert.equal(decide(policy, "manage_crm_objects_mcp_crm-acme"), "ask");
  assert.equal(decide(policy, "search_crm_objects_mcp_crm-acme"), "allow");
  assert.equal(decide(policy, "tool_guidance_mcp_crm-acme"), "allow");
  assert.equal(decide(policy, "tool_guidance_2_mcp_crm-acme"), "ask");
  // Slack and Brevo opted in too (LOR-557): an unlisted or write tool asks, a listed read does not.
  assert.equal(decide(policy, "slack_send_message_mcp_slack-acme"), "ask");
  assert.equal(decide(policy, "slack_brand_new_tool_mcp_slack-acme"), "ask");
  assert.equal(decide(policy, "slack_read_channel_mcp_slack-acme"), "allow");
  assert.equal(decide(policy, "brevo_get_account_mcp_campaigns-acme"), "allow");
  assert.equal(decide(policy, "brevo_send_email_mcp_campaigns-acme"), "deny");
  assert.equal(decide(policy, "brevo_brand_new_tool_mcp_campaigns-acme"), "ask");
  // gws did not opt in: unlisted tools there still pass as before.
  assert.equal(decide(policy, "get_drive_file_content_mcp_gws"), "allow");
});

test("readTools without gateUnclassified is refused, naming the field", () => {
  assert.throws(
    () => loadFixture("tenant.homebase.fixture.yaml", (raw) => { raw.servers[0].readTools = ["list_*"]; }),
    /readTools/,
  );
});

test("a tool named both a read and a write is refused rather than silently gated", () => {
  assert.throws(
    () =>
      loadFixture("tenant.homebase.fixture.yaml", (raw) => {
        const server = raw.servers.find((s) => s.name === "gws-personal");
        server.gateUnclassified = true;
        server.readTools = ["send_gmail_message"];
      }),
    /send_gmail_message.*readTools/,
  );
});

test("a read glob with a narrower write exception loads, and the exception still asks", () => {
  const tenant = loadFixture("tenant.homebase.fixture.yaml", (raw) => {
    const server = raw.servers.find((s) => s.name === "gws-personal");
    server.gateUnclassified = true;
    server.readTools = ["get_*"];
    server.writeTools = ["get_secret"];
  });
  const policy = toolApprovalOf(tenant);
  assert.equal(decide(policy, "get_secret_mcp_gws-personal"), "ask");
  assert.equal(decide(policy, "get_events_mcp_gws-personal"), "allow");
});
