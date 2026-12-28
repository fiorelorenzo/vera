import { liveServers } from "../tenant/assignment-tools.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { WORKSPACE_OPTIONAL_WRITE_TOOLS, loadTenant } from "../tenant/tenant.mjs";
import { useAnthropic, useBedrock, useVertex } from "../tenant/tenant-models.fixture.mjs";
import { renderLibrechat } from "./render-librechat.mjs";
import { renderEnv } from "./render-env.mjs";
import { sectionPermissions } from "../tenant/sections.mjs";
import { agentToolKey } from "../shared/tool-cost.mjs";
import { createTools } from "../services/watch/tools.mjs";
import { createTools as createPagesTools } from "../services/pages/tools.mjs";
import { createTools as createWorkspaceTools } from "../services/workspace/tools.mjs";
import { createTools as createArtifactsTools } from "../services/artifacts/tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function fixtureTenant() {
  const dir = mkdtempSync(join(tmpdir(), "render-librechat-test-"));
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The watch server was added after the first fixture; this helper drops it again.
function withoutWatch(tenant) {
  const copy = structuredClone(tenant);
  copy.servers = copy.servers.filter((s) => s.name !== "watch");
  for (const voice of copy.voices) {
    voice.servers = voice.servers.filter((n) => n !== "watch");
    delete voice.deny.watch;
  }
  copy.features.watch = false;
  return copy;
}

test("renders valid YAML that js-yaml-equivalent parsing accepts", () => {
  const text = renderLibrechat(fixtureTenant());
  assert.match(text, /^version: /);
  const parsed = parseYaml(text);
  assert.equal(parsed.version, "1.3.15");
});

// A render followed by a sync that fails must not leave the head on empty ids ("Model spec mismatch" on every voice,
// 2026-10-15 and 2026-10-20): the remembered map fills each voice it names, and a voice it never synced stays empty.
test("modelSpecs carry the remembered agent ids, and an empty id only for a voice never synced", () => {
  const tenant = fixtureTenant();
  const [first, ...rest] = tenant.voices;
  const specs = (agentIds) => Object.fromEntries(parseYaml(renderLibrechat(tenant, { agentIds })).modelSpecs.list.map((s) => [s.name, s.preset.agent_id]));
  const remembered = specs({ [first.id]: "agent_remembered", "no-such-voice": "agent_stale" });
  assert.equal(remembered[first.id], "agent_remembered");
  for (const voice of rest) assert.equal(remembered[voice.id], "", `voice ${voice.id}`);
  assert.ok(!("no-such-voice" in remembered), "an id for a voice the tenant dropped is not rendered");
  assert.ok(Object.values(specs(undefined)).every((id) => id === ""), "no map: every id empty, as on a first render");
});

// `softDefault` marks the voice a new chat opens on, and the render and `sync-agents` must agree on which one that is.
// The render used to read `subagents`, so a default voice with none lost the mark to the first voice that had them.
test("modelSpecs mark the softDefault voice and list it first, whether or not it has subagents", () => {
  const tenant = structuredClone(fixtureTenant());
  const [a, b] = tenant.voices;
  for (const voice of tenant.voices) { voice.softDefault = false; delete voice.subagents; }
  b.softDefault = true; // the default is the second voice and has no subagents
  a.subagents = { childVoices: [b.id], allowSelf: false }; // the first voice has them and is not the default
  const list = parseYaml(renderLibrechat(tenant)).modelSpecs.list;
  assert.equal(list[0].name, b.id);
  assert.deepEqual(list.filter((s) => s.softDefault).map((s) => s.name), [b.id]);
});

// `writeTools` merges into the same endpoint-level `ask` list, with a card reason.
// The homebase fixture curates its gate the hand-curated way (server `approval.ask` lists, no
// `writeTools` anywhere): no `reason` key is emitted for a tenant that declares no write tools.
test("toolApproval carries no `reason` when no server declares writeTools", () => {
  // The group memory server opts into the unclassified gate, which carries a reason of its own: leave it out here.
  const tenant = withoutWatch(fixtureTenant());
  tenant.servers = tenant.servers.filter((s) => s.name !== "team-memory");
  for (const voice of tenant.voices) {
    voice.servers = voice.servers.filter((n) => n !== "team-memory");
    delete voice.keep["team-memory"];
  }
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.ok(!("reason" in rendered.endpoints.agents.toolApproval));
});

// creating or deleting a watch makes the box fetch URLs on the owner's behalf, so both
// raise the approval card; listing, pausing, resuming and checking one do not. The patterns are
// matched against the key the head builds, which drops a leading `<server>_` from the tool name,
// so the test derives the keys from the tool names the real server advertises instead of
// trusting the spelling written in the fixture.
test("the fixture's watch server is mounted over loopback and its approval patterns match the keys of watch_create and watch_delete only", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(rendered.mcpServers.watch.url, "http://127.0.0.1:8324/mcp");
  const { ask, reason } = rendered.endpoints.agents.toolApproval;
  assert.match(reason, /\{tool\}/);
  const advertised = createTools({ engine: {} }).definitions.map((t) => t.name);
  assert.deepEqual(advertised.sort(), ["watch_check_now", "watch_create", "watch_delete", "watch_list", "watch_pause", "watch_resume"]);
  const gated = advertised.filter((name) => ask.includes(`${agentToolKey("watch", name)}`));
  assert.deepEqual(gated.sort(), ["watch_create", "watch_delete"]);
});

// Every pages tool that changes or removes a document asks. The tool names are `page_*`,
// which does not start with the server name `pages_`, so the head keeps them whole in the key
// (`page_edit_mcp_pages`); the test derives the keys from the tools the real server advertises.
test("a pages server's writeTools match the approval keys of page_create, page_edit, page_delete and page_restore only", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.pages = true;
  tenant.servers.push({ ...watch, name: "pages", transport: { kind: "streamable-http", url: "http://127.0.0.1:8325/mcp" }, auth: { ...watch.auth, ref: "PAGES_API_KEY" }, healthcheck: { tool: "page_list", args: {} }, writeTools: ["page_create", "page_edit", "page_delete", "page_restore"] });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.pages.url, "http://127.0.0.1:8325/mcp");
  const { ask } = rendered.endpoints.agents.toolApproval;
  const advertised = createPagesTools({ pages: {} }).definitions.map((t) => t.name);
  const gated = advertised.filter((name) => ask.includes(agentToolKey("pages", name)));
  assert.deepEqual(gated.sort(), ["page_create", "page_delete", "page_edit", "page_restore"]);
  assert.deepEqual(advertised.filter((n) => !gated.includes(n)).sort(), ["page_history", "page_list", "page_read"]);
});

// Only workspace_delete asks, and the rendered header carries the identity for the audience `workspace` (the head adds the voice per call).
test("a workspace server's writeTools match the approval key of workspace_delete only, and its header is the identity placeholder of the workspace audience", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.workspace = true;
  tenant.servers.push({ ...watch, name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { ...watch.auth, ref: "WORKSPACE_API_KEY" }, healthcheck: { tool: "workspace_list", args: {} }, writeTools: ["delete"] });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.workspace.url, "http://127.0.0.1:8330/mcp");
  assert.equal(rendered.mcpServers.workspace.headers["x-vera-identity"], "{{VERA_IDENTITY:workspace}}");
  const { ask } = rendered.endpoints.agents.toolApproval;
  const advertised = createWorkspaceTools({ workspace: {} }).definitions.map((t) => t.name);
  const gated = advertised.filter((name) => ask.includes(agentToolKey("workspace", name)));
  assert.deepEqual(gated, ["workspace_delete"]);
  assert.equal(advertised.length, 13);
});

// The renderer, not the tenant file, turns the browser mount's file tools on: a browser mount that a voice mounts together with the workspace.
test("a browser mount whose voice mounts the workspace gets --workspace-tools and the workspace's address, its bearer by name and its own name, and no mount without that voice does", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.workspace = true;
  tenant.servers.push({ ...watch, name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { ...watch.auth, ref: "WORKSPACE_API_KEY" }, healthcheck: { tool: "workspace_list", args: {} }, writeTools: ["delete"] });
  tenant.voices.find((v) => v.id === "studio").servers.push("workspace");
  const before = structuredClone(tenant.servers.find((s) => s.name === "browser-studio").transport.args);
  const rendered = parseYaml(renderLibrechat(tenant));
  const studio = rendered.mcpServers["browser-studio"];
  assert.deepEqual(studio.args.slice(0, 5), ["/app/browser-guard/mcp-shim.mjs", "--workspace-tools", "--turn-tabs", "--handoff-tools", "--"]);
  assert.deepEqual([studio.env.BROWSER_WORKSPACE_URL, studio.env.BROWSER_WORKSPACE_KEY, studio.env.BROWSER_WORKSPACE_MOUNT], ["http://127.0.0.1:8330", "${WORKSPACE_API_KEY}", "browser-studio"]);
  assert.equal(JSON.stringify(studio.args).includes("WORKSPACE_API_KEY"), false, "no credential, not even its name, in the argv");
  assert.equal(studio.env.VERA_IDENTITY_KEY, undefined, "no key that signs is given to a mount");
  assert.deepEqual(tenant.servers.find((s) => s.name === "browser-studio").transport.args, before, "the tenant's own args are not edited");
  // No voice mounts `browser` and the workspace together, so that mount stays as it was.
  assert.equal(rendered.mcpServers.browser.args.includes("--workspace-tools"), false);
  assert.equal(Object.keys(rendered.mcpServers.browser.env).some((name) => name.startsWith("BROWSER_WORKSPACE")), false);
  // With the feature off nothing is added, whatever the voices mount.
  tenant.features.workspace = false;
  const off = parseYaml(renderLibrechat(tenant)).mcpServers["browser-studio"];
  assert.equal(off.args.includes("--workspace-tools"), false);
  assert.equal(Object.keys(off.env).some((name) => name.startsWith("BROWSER_WORKSPACE")), false);
});

// No workspace tool asks by default (each acts on the calling voice's own folder, where the trash undoes it); a tenant that lists `delete` or `run` in the server's writeTools gets the card.
test("workspace_delete and workspace_run are approval-free unless the tenant lists them in the workspace server's writeTools", () => {
  const gatedTools = (writeTools) => {
    const tenant = fixtureTenant();
    const watch = tenant.servers.find((s) => s.name === "watch");
    tenant.features.workspace = true;
    tenant.servers.push({ ...watch, name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { ...watch.auth, ref: "WORKSPACE_API_KEY" }, healthcheck: { tool: "workspace_list", args: {} }, writeTools });
    const { ask } = parseYaml(renderLibrechat(tenant)).endpoints.agents.toolApproval;
    return createWorkspaceTools({ workspace: {} }).definitions.map((t) => t.name).filter((name) => ask.includes(agentToolKey("workspace", name)));
  };
  assert.deepEqual(gatedTools([]), []);
  assert.deepEqual(gatedTools(["delete"]), ["workspace_delete"]);
  assert.deepEqual(gatedTools(WORKSPACE_OPTIONAL_WRITE_TOOLS), ["workspace_delete", "workspace_run"]);
});

// Only close_artifact (it deletes) asks. The tool names are `*_artifact(s)`, none starting with `artifacts_`,
// so the head keeps them whole in the key; derived from the tools the real server advertises.
test("an artifacts server's writeTools match the approval key of close_artifact only", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.artifacts = true;
  tenant.servers.push({ ...watch, name: "artifacts", transport: { kind: "streamable-http", url: "http://127.0.0.1:8327/mcp" }, auth: { ...watch.auth, ref: "ARTIFACTS_API_KEY" }, healthcheck: { tool: "list_artifacts", args: {} }, writeTools: ["close_artifact"] });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.artifacts.url, "http://127.0.0.1:8327/mcp");
  const { ask } = rendered.endpoints.agents.toolApproval;
  const advertised = createArtifactsTools({ store: {} }).definitions.map((t) => t.name);
  const gated = advertised.filter((name) => ask.includes(agentToolKey("artifacts", name)));
  assert.deepEqual(gated, ["close_artifact"]);
});

// A server's `fileLinks` render as the fork's own `mcpServers.<name>.fileLinks`; a server that
// declares none carries no key at all, so every other rendered file stays byte-identical.
test("fileLinks render under the declaring server only", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.deepEqual(rendered.mcpServers["gws-personal"].fileLinks, ["/attachments/"]);
  assert.deepEqual(rendered.mcpServers["gws-acme"].fileLinks, ["/attachments/"]);
  for (const [name, entry] of Object.entries(rendered.mcpServers)) {
    if (name !== "gws-personal" && name !== "gws-acme") assert.ok(!("fileLinks" in entry), `${name} declares no file links`);
  }
});

// A server's `fileLinkOrigin` renders as `mcpServers.<name>.fileLinkOrigin`, beside the prefixes it applies to, and nowhere else.
test("fileLinkOrigin renders under the declaring server only", () => {
  const tenant = fixtureTenant();
  const personal = tenant.servers.find((s) => s.name === "gws-personal");
  personal.fileLinkOrigin = "https://vera.homebase.example.com";
  personal.fileLinkTools = ["get_drive_file_download_url"];
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers["gws-personal"].fileLinkOrigin, "https://vera.homebase.example.com");
  assert.deepEqual(rendered.mcpServers["gws-personal"].fileLinkTools, ["get_drive_file_download_url"]);
  for (const [name, entry] of Object.entries(rendered.mcpServers)) {
    if (name !== "gws-personal") assert.ok(!("fileLinkOrigin" in entry) && !("fileLinkTools" in entry), `${name} declares no link origin or tools`);
  }
});

// A server's `fileRefs` render as the fork's `mcpServers.<name>.fileRefs`, with the shape written out; a server that declares
// none carries no key at all.
test("fileRefs render under the declaring server only, with the shape spelled out", () => {
  const tenant = fixtureTenant();
  tenant.servers.find((s) => s.name === "gws-personal").fileRefs = [{ tool: "create_drive_file", argument: "base64_content", shape: "base64", sha256: "base64_sha256", mimeType: "content_mime_type" }, { tool: "upload", argument: "data", shape: "base64" }];
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.mcpServers["gws-personal"].fileRefs, [
    { tool: "create_drive_file", argument: "base64_content", shape: "base64", sha256: "base64_sha256", mimeType: "content_mime_type" },
    { tool: "upload", argument: "data", shape: "base64" },
  ]);
  for (const [name, entry] of Object.entries(rendered.mcpServers)) {
    if (name !== "gws-personal") assert.ok(!("fileRefs" in entry), `${name} declares no file references`);
  }
});

// OpenWA returns media only as base64 inside a result, so the hosted openwa kind renders `inlineFiles: true`
// (read by the head's `mcpInlineFiles.js`); every other server carries no such key.
test("inlineFiles render under the hosted openwa server only", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.servers.push({ ...watch, name: "whatsapp", hosted: { kind: "openwa", account: "whatsapp" } });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.whatsapp.inlineFiles, true);
  for (const [name, entry] of Object.entries(rendered.mcpServers)) {
    if (name !== "whatsapp") assert.ok(!("inlineFiles" in entry), `${name} is not an openwa server`);
  }
});

// The workspace server's two chat-file tools are carried out by the head (`mcpWorkspaceChat.js`), so only that server renders `workspaceChatFiles: true`.
test("workspaceChatFiles render under the workspace server only", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.workspace = true;
  tenant.servers.push({ ...watch, name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { ...watch.auth, ref: "WORKSPACE_API_KEY" }, healthcheck: { tool: "workspace_list", args: {} } });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.workspace.workspaceChatFiles, true);
  for (const [name, entry] of Object.entries(rendered.mcpServers)) {
    if (name !== "workspace") assert.ok(!("workspaceChatFiles" in entry), `${name} is not the workspace server`);
  }
});

test("a delegated run holds the personal memory's recall and the sandbox's run from its first step, and no other server's tool", () => {
  const tenant = fixtureTenant();
  const watch = tenant.servers.find((s) => s.name === "watch");
  tenant.features.workspace = true;
  tenant.servers.push({ ...watch, name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { ...watch.auth, ref: "WORKSPACE_API_KEY" }, healthcheck: { tool: "workspace_list", args: {} } });
  const loaded = Object.entries(parseYaml(renderLibrechat(tenant)).mcpServers).flatMap(([name, entry]) => (entry.loadedWhenDelegated ? [[name, entry.loadedWhenDelegated]] : []));
  const personal = tenant.servers.filter((s) => s.memory === "personal").map((s) => [s.name, ["recall"]]);
  assert.ok(personal.length > 0, "the fixture mounts a personal memory");
  assert.deepEqual(Object.fromEntries(loaded), Object.fromEntries([...personal, ["workspace", ["run"]]]));
});

test("a server's writeTools merge into toolApproval.ask with the `_mcp_` suffix and carry the reason", () => {
  const tenant = fixtureTenant();
  const server = tenant.servers.find((s) => s.name === "gws-personal");
  // `send_gmail_message` is deliberately one the fixture's own `approval.ask` already names:
  // the merge has to deduplicate, one pattern cannot raise two cards.
  server.writeTools = ["send_gmail_message", "create_*"];
  const rendered = parseYaml(renderLibrechat(tenant));
  const approval = rendered.endpoints.agents.toolApproval;
  assert.equal(approval.ask.filter((p) => p === "send_gmail_message_mcp_gws-personal").length, 1);
  assert.ok(approval.ask.includes("create_*_mcp_gws-personal"));
  assert.match(approval.reason, /\{tool\}/);
});

// A hosted installation: the server signs in with Vera's app, so the head is given the connect service and no secret; a file that mixes the two does not load.
test("a server signed in with Vera's app renders the connect service and no client secret, and takes no client of its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-librechat-connect-"));
  const write = (change) => {
    const file = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
    file.servers.push({ name: "crm-acme", transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" }, auth: { kind: "oauth", connect: "slack", scope: "read" }, chatMenu: false, timeout: 60000, identity: "acme-crm" });
    change?.(file);
    writeFileSync(join(dir, "tenant.yaml"), JSON.stringify(file));
    return loadTenant(dir);
  };
  try {
    const rendered = parseYaml(renderLibrechat(write((file) => (file.connect = { url: "https://connect.example.com/" }))));
    assert.deepEqual(rendered.mcpServers["crm-acme"].oauth, {
      authorization_url: "https://connect.example.com/start",
      token_url: "https://connect.example.com/v1/token",
      revocation_endpoint: "https://connect.example.com/v1/revoke",
      client_id: "vera-connect:slack",
      connect_url: "https://connect.example.com",
      connect_provider: "slack",
      scope: "read",
    });
    assert.equal(rendered.mcpServers["crm-acme"].requiresOAuth, true);
    // The head takes no other address than the one its environment names.
    const env = (tenant) => renderEnv(tenant).split("\n").filter((line) => line.startsWith("TENANT_CONNECT_URL="));
    assert.deepEqual(env(write((file) => (file.connect = { url: "https://connect.example.com/" }))), ["TENANT_CONNECT_URL=https://connect.example.com"]);
    assert.deepEqual(env(fixtureTenant()), []);
    assert.throws(() => write(), /names no connect service/);
    assert.throws(
      () =>
        write((file) => {
          file.connect = { url: "https://connect.example.com" };
          file.servers.at(-1).auth.tokenUrl = "https://elsewhere.example.com/token";
        }),
      /takes no client of its own \(tokenUrl\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The issue's own acceptance shape: a acme-style tenant (no escalation gate) declaring one
// write tool per server. The upstream acceptance of this exact block shape, `reason` included,
// was proven against LibreChat's own `agentsEndpointSchema` in a spike (see the PR
// body); that package is not a dependency of this one, so it is not re-parsed here.
test("writeTools render the confirmation block for a one-server tenant", () => {
  const tenant = fixtureTenant();
  tenant.servers = [
    {
      name: "crm-acme",
      transport: { kind: "streamable-http", url: "https://api.hubapi.com/mcp" },
      auth: { kind: "oauth" },
      chatMenu: false,
      timeout: 60000,
      identity: "acme-crm",
      approval: { ask: [], deny: [] },
      askCalls: [],
      writeTools: ["update_contact", "create_note"],
    },
  ];
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.endpoints.agents.toolApproval.ask, [
    "update_contact_mcp_crm-acme",
    "create_note_mcp_crm-acme",
  ]);
  assert.deepEqual(rendered.endpoints.agents.toolApproval.deny, []);
  assert.equal(rendered.endpoints.agents.toolApproval.enabled, true);
  assert.match(rendered.endpoints.agents.toolApproval.reason, /write action/);
});

test("every server gets a one-line doc comment pointing at docs/develop/servers/<name>.md, and a memory server at docs/develop/servers/hindsight.md whatever its name", () => {
  const text = renderLibrechat(fixtureTenant());
  for (const server of liveServers(fixtureTenant())) {
    assert.match(text, new RegExp(`# see docs/develop/servers/${server.memory ? "hindsight" : server.name}\\.md`), `server "${server.name}"`);
  }
});

test("corpusDocsDir overrides where the doc comment points", () => {
  const text = renderLibrechat(fixtureTenant(), { corpusDocsDir: "tenant/docs/develop/servers" });
  assert.match(text, /# see tenant\/docs\/develop\/servers\/hindsight\.md/);
});

test("a header-auth server's Authorization value carries the credential ref, never a value", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(rendered.mcpServers["linear-homebase"].headers.Authorization, "Bearer ${LINEAR_HOMEBASE_API_KEY}");
});

test("a browser server fronted by the guard shim is launched as a person-started run, and a plain stdio server is not", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(rendered.mcpServers.browser.env.BROWSER_INITIATOR, "person");
  assert.equal(rendered.mcpServers["browser-studio"].env.BROWSER_INITIATOR, "person");
  assert.equal(rendered.mcpServers.memory.env, undefined);
});

test("a browser mount renders sequential: true and another server does not carry the key", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(rendered.mcpServers.browser.sequential, true);
  assert.equal(rendered.mcpServers["browser-studio"].sequential, true);
  assert.equal("sequential" in rendered.mcpServers.memory, false);
});

test("a mount switches the typed-password tools on with the flag before the --, which reaches the shim's argv unchanged (a tenant's env takes credential names, not values)", () => {
  const tenant = fixtureTenant();
  const browser = tenant.servers.find((x) => x.name === "browser");
  const at = browser.transport.args.indexOf("--");
  browser.transport.args.splice(at, 0, "--secret-tools");
  const rendered = parseYaml(renderLibrechat(tenant));
  const args = rendered.mcpServers.browser.args;
  assert.deepEqual(args.slice(0, 4), ["/app/browser-guard/mcp-shim.mjs", "--turn-tabs", "--secret-tools", "--"]);
  assert.equal(rendered.mcpServers["browser-studio"].args.includes("--secret-tools"), false, "per mount: the others stay dark");
});

test("a mount keeps a picture of each page with --page-frames before the --, which reaches the shim's argv unchanged and only on the mount that names it", () => {
  const tenant = fixtureTenant();
  const browser = tenant.servers.find((x) => x.name === "browser");
  browser.transport.args.splice(browser.transport.args.indexOf("--"), 0, "--page-frames");
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.mcpServers.browser.args.slice(0, 4), ["/app/browser-guard/mcp-shim.mjs", "--turn-tabs", "--page-frames", "--"]);
  for (const other of ["browser-studio"]) assert.equal(rendered.mcpServers[other].args.includes("--page-frames"), false, "per mount: the others keep no picture");
  // The flag sits beside the secret tools' without either changing the other.
  browser.transport.args.splice(1, 0, "--secret-tools");
  const both = parseYaml(renderLibrechat(tenant)).mcpServers.browser.args;
  assert.deepEqual(both.slice(0, 5), ["/app/browser-guard/mcp-shim.mjs", "--turn-tabs", "--secret-tools", "--page-frames", "--"]);
});

// A mount that hands its own profile's screen over is told which profile, where the escalation service is and who is asking by its environment.
test("a mount with --handoff-tools gets the escalation address of its own profile and its person, and no key", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  const studio = rendered.mcpServers["browser-studio"];
  assert.deepEqual(studio.args.slice(0, 4), ["/app/browser-guard/mcp-shim.mjs", "--turn-tabs", "--handoff-tools", "--"]);
  assert.deepEqual(studio.env, {
    BROWSER_TOKEN: "${BROWSER_TOKEN_STUDIO}",
    BROWSER_INITIATOR: "person",
    BROWSER_GATE_KEY: "${BROWSER_GATE_KEY}",
    BROWSER_HANDOFF_URL: "http://127.0.0.1:8321/handoff/studio",
    BROWSER_USER_ID: "{{LIBRECHAT_USER_ID}}",
  });
  assert.equal(JSON.stringify(studio.args).includes("BROWSER_GATE_KEY"), false, "no credential, not even its name, in the argv");
  assert.deepEqual(Object.keys(rendered.mcpServers.browser.env), ["BROWSER_TOKEN", "BROWSER_INITIATOR", "BROWSER_GATE_KEY"], "a mount without the flag gets none of the handoff variables");
  assert.equal(Object.keys(rendered.mcpServers).some((name) => name.startsWith("handoff-")), false);
  // The profile is the mount's own: its identity when it has one, never a name the model passes.
  const tenant = fixtureTenant();
  tenant.servers.find((x) => x.name === "browser-studio").identity = "workshop";
  assert.equal(parseYaml(renderLibrechat(tenant)).mcpServers["browser-studio"].env.BROWSER_HANDOFF_URL, "http://127.0.0.1:8321/handoff/workshop");
});

// The browser card asks a gated call in the chat through a PreToolUse hook the head loads at start-up.
test("a tenant with browser mounts renders the chat-approval hook with each mount's CDP port, from its own --browserUrl", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(rendered.endpoints.agents.toolApproval.enabled, true);
  const [hook, ...more] = rendered.endpoints.agents.toolApproval.hooks;
  assert.equal(more.length, 0);
  assert.ok(hook.module.endsWith("/chat-approval-hook.mjs") && hook.matcher);
  assert.deepEqual(hook.options.servers, { browser: 9391, "browser-studio": 9394 });
  assert.ok(hook.options.gateUrl.endsWith("/browser-gate"));
});

test("a tenant with no browser mount renders no hook, and a mount with no --browserUrl is left out of the hook's map", () => {
  const tenant = fixtureTenant();
  const noPort = structuredClone(tenant);
  const mount = noPort.servers.find((x) => x.name === "browser-studio");
  mount.transport.args.splice(mount.transport.args.indexOf("--browserUrl"), 2);
  assert.deepEqual(parseYaml(renderLibrechat(noPort)).endpoints.agents.toolApproval.hooks[0].options.servers, { browser: 9391 });
  tenant.servers = tenant.servers.filter((x) => x.name !== "browser" && !x.name.startsWith("browser-"));
  for (const voice of tenant.voices) {
    voice.servers = voice.servers.filter((n) => n !== "browser" && !n.startsWith("browser-"));
    delete voice.deny.browser;
    delete voice.deny["browser-studio"];
  }
  tenant.features.browser = false;
  assert.equal("hooks" in parseYaml(renderLibrechat(tenant)).endpoints.agents.toolApproval, false);
});

test("a server's title renders in the tenant's default language, and a server with none renders none", () => {
  const tenant = fixtureTenant();
  tenant.servers.find((x) => x.name === "browser").title = { "it-IT": "Chrome personale", en: "Personal Chrome" };
  tenant.servers.find((x) => x.name === "browser-studio").title = "Chrome Studio";
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.mcpServers.browser.title, "Chrome personale");
  assert.equal(rendered.mcpServers["browser-studio"].title, "Chrome Studio");
  assert.equal("title" in rendered.mcpServers.memory, false);
});

test("a stdio server's env carries credential refs as placeholders, never values", () => {
  const tenant = fixtureTenant();
  const stdio = tenant.servers.find((s) => s.transport.kind === "stdio");
  stdio.transport.env = { DSN: "SOME_DSN_REF" };
  const rendered = parseYaml(renderLibrechat(tenant));
  // The fixture's stdio servers are the two shim-fronted browsers, which also get their initiator.
  assert.deepEqual(rendered.mcpServers[stdio.name].env, { DSN: "${SOME_DSN_REF}", BROWSER_INITIATOR: "person", BROWSER_GATE_KEY: "${BROWSER_GATE_KEY}" });
  assert.equal(rendered.mcpServers.memory.env, undefined);
});

// anthropic/bedrock/vertex providers. The fixture's own provider ("claude") keeps every
// model reference valid when only its kind changes; bedrock swaps in Acme's closed EU model list (the issue's own example ids).
const bedrockTenant = (extras) => useBedrock(fixtureTenant(), extras);
const vertexTenant = () => useVertex(fixtureTenant());
const anthropicTenant = () => useAnthropic(fixtureTenant());
/** The model id of a reference. */
const modelIdOf = (ref) => ref.slice(ref.indexOf("/") + 1);

test("endpoints.anthropic carries titleModel/memory.agent.model for the direct and vertex providers", () => {
  for (const tenant of [anthropicTenant(), vertexTenant()]) {
    assert.deepEqual(parseYaml(renderLibrechat(tenant)).memory, { disabled: true }, "Hindsight is the memory: the native agent is off");
    tenant.features.memory = false;
    const rendered = parseYaml(renderLibrechat(tenant));
    assert.equal(rendered.endpoints.anthropic.titleConvo, true);
    assert.equal(rendered.endpoints.anthropic.titleModel, modelIdOf(tenant.models.services.titles.model));
    assert.ok(!("bedrock" in rendered.endpoints));
    assert.equal(rendered.memory.disabled, false);
    assert.equal(rendered.memory.agent.provider, "anthropic");
    assert.equal(rendered.memory.agent.model, modelIdOf(tenant.models.routing.memoryAgent));
  }
});

test("endpoints.bedrock (not endpoints.anthropic) carries titleModel/memory.agent.model for the bedrock endpoint", () => {
  const tenant = bedrockTenant();
  tenant.features.memory = false;
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.ok(!("anthropic" in rendered.endpoints));
  assert.equal(rendered.endpoints.bedrock.titleConvo, true);
  assert.equal(rendered.endpoints.bedrock.titleModel, modelIdOf(tenant.models.services.titles.model));
  assert.equal(rendered.memory.disabled, false);
  assert.equal(rendered.memory.agent.provider, "bedrock");
  assert.equal(rendered.memory.agent.model, modelIdOf(tenant.models.routing.memoryAgent));
});

test("a bedrock provider with no guardrail or inferenceProfileArn renders neither guardrailConfig nor inferenceProfiles", () => {
  const rendered = parseYaml(renderLibrechat(bedrockTenant()));
  assert.ok(!("guardrailConfig" in rendered.endpoints.bedrock));
  assert.ok(!("inferenceProfiles" in rendered.endpoints.bedrock));
});

// GuardrailConfiguration in the fork's packages/api/src/types/bedrock.ts.
test("endpoints.bedrock.guardrailConfig carries id/version from the provider's guardrail, trace mapped to enabled/disabled", () => {
  const onTenant = bedrockTenant({ guardrail: { id: "acme-pii-mask", version: "3", trace: true } });
  const onRendered = parseYaml(renderLibrechat(onTenant));
  assert.deepEqual(onRendered.endpoints.bedrock.guardrailConfig, {
    guardrailIdentifier: "acme-pii-mask",
    guardrailVersion: "3",
    trace: "enabled",
  });
  assert.ok(!("inferenceProfiles" in onRendered.endpoints.bedrock));

  const offTenant = bedrockTenant({ guardrail: { id: "acme-pii-mask", version: "3", trace: false } });
  const offRendered = parseYaml(renderLibrechat(offTenant));
  assert.equal(offRendered.endpoints.bedrock.guardrailConfig.trace, "disabled");
});

// `inferenceProfiles` is a model-id -> ARN map (initialize.ts:251-255 in the fork),
// not a rewrite of the model ids themselves; see buildBedrockExtras's own comment.
test("endpoints.bedrock.inferenceProfiles maps every model id of the provider to its inferenceProfileArn", () => {
  const arn = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/acme";
  const tenant = bedrockTenant({ inferenceProfileArn: arn });
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.endpoints.bedrock.inferenceProfiles, Object.fromEntries(tenant.models.providers[0].models.map((model) => [model.id, arn])));
  assert.ok(!("guardrailConfig" in rendered.endpoints.bedrock));
});

test("titleModel comes from models.services.titles", () => {
  const tenant = fixtureTenant();
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.endpoints.anthropic.titleModel, modelIdOf(tenant.models.services.titles.model));
});

test("registration.allowedDomains carries auth.allowedDomains only for oidc", () => {
  const emailOnly = parseYaml(renderLibrechat(fixtureTenant()));
  assert.deepEqual(emailOnly.registration.allowedDomains, []);

  const tenant = fixtureTenant();
  tenant.auth = { kind: "oidc", provider: "google", allowedDomains: ["acme.example.com", "acme.example.org"] };
  const sso = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(sso.registration.allowedDomains, ["acme.example.com", "acme.example.org"]);
});

test("interface carries the tenant's welcome and legal URLs; no customFooter (the fork strips it)", () => {
  const tenant = fixtureTenant();
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.interface.customWelcome, tenant.welcome);
  // The fork's `interfaceSchema` has no `customFooter` key (verified against
  // `product`: `interfaceSchema.parse({ customFooter: "x" })` returns no such key), so the
  // footer renders as `CUSTOM_FOOTER` in the env instead (`render-env.test.mjs`). Emitting
  // it here was dead config the schema quietly stripped.
  assert.ok(!("customFooter" in rendered.interface));
  assert.equal(rendered.interface.privacyPolicy.externalUrl, `https://${tenant.domain}/legal/privacy.html`);
  assert.equal(rendered.interface.privacyPolicy.openNewTab, true);
  assert.equal(rendered.interface.termsOfService.externalUrl, `https://${tenant.domain}/legal/terms.html`);
  assert.equal(rendered.interface.termsOfService.openNewTab, true);
});

test("access.agents: central (the default) sets disableBuilder and keeps the agents usable and writable (the sync account is an administrator); personal leaves the builder", () => {
  const tenant = fixtureTenant();
  assert.equal(tenant.access.agents, "central");
  const central = parseYaml(renderLibrechat(tenant));
  // The builder is closed by `disableBuilder` and the role documents; the interface names no `create`, so a head start does not give it back (see the test on the role sync below).
  assert.deepEqual(central.interface.agents, { use: true, share: false, public: false });
  assert.equal(central.interface.marketplace.use, false);
  assert.equal(central.endpoints.agents.disableBuilder, true, "the rail reads this beside the section list");
  const personal = structuredClone(tenant);
  personal.access.agents = "personal";
  const rendered = parseYaml(renderLibrechat(personal));
  assert.deepEqual(rendered.interface.agents, central.interface.agents);
  assert.equal(rendered.interface.marketplace.use, false, "the marketplace stays closed in both");
  assert.ok(!("disableBuilder" in rendered.endpoints.agents));
});

test("endpoints.anthropic carries titleConvo/titleModel/titlePrompt from models.services.titles and models.titles", () => {
  const tenant = fixtureTenant();
  assert.equal(tenant.models.titles.language, "conversation");
  const conversationRendered = parseYaml(renderLibrechat(tenant));
  assert.equal(conversationRendered.endpoints.anthropic.titleConvo, true);
  assert.equal(conversationRendered.endpoints.anthropic.titleModel, modelIdOf(tenant.models.services.titles.model));
  assert.match(conversationRendered.endpoints.anthropic.titlePrompt, /\{convo\}/);
  assert.match(conversationRendered.endpoints.anthropic.titlePrompt, /same language the conversation itself is in/);
  assert.doesNotMatch(conversationRendered.endpoints.anthropic.titlePrompt, /Italian/);

  tenant.models = { ...tenant.models, titles: { ...tenant.models.titles, language: "locale" } };
  const localeRendered = parseYaml(renderLibrechat(tenant));
  assert.equal(localeRendered.endpoints.anthropic.titleConvo, true);
  assert.equal(localeRendered.endpoints.anthropic.titleModel, modelIdOf(tenant.models.services.titles.model));
  assert.match(localeRendered.endpoints.anthropic.titlePrompt, /\{convo\}/);
  assert.match(localeRendered.endpoints.anthropic.titlePrompt, /in Italian, regardless of/);
});

test("with no title service, no endpoint carries a titleModel and every provider titles with the conversation's own model", () => {
  const tenant = fixtureTenant();
  delete tenant.models.services.titles;
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.endpoints.anthropic.titleConvo, true);
  assert.equal("titleModel" in rendered.endpoints.anthropic, false);
});

test("every flag false drops dispatch/escalation/browser/memory from mcpServers, toolApproval and allowedAddresses", () => {
  const tenant = fixtureTenant();
  // Mutating the loaded object directly, same as the "endpoint" test above: `features` all
  // false is the state a Acme-shaped render starts from, and
  // renderLibrechat never consults `voices[].servers` to decide what to mount, so this alone
  // exercises the filter without needing a tenant that also drops the now-invalid mounts.
  tenant.features = {
    escalation: false,
    browser: false,
    memory: false,
    inboxPush: false,
    budgetGuard: false,
    meilisearch: false,
  };
  const rendered = parseYaml(renderLibrechat(tenant));
  for (const name of ["dispatch", "escalation", "browser", "memory"]) {
    assert.ok(!(name in rendered.mcpServers), `mcpServers should not carry "${name}"`);
  }
  // "browser-studio" is Studio's own separate profile, not gated by the shared "browser"
  // flag (only the literal server name "browser" is), so it survives untouched.
  assert.ok("browser-studio" in rendered.mcpServers);
  const approvalPatterns = [...rendered.endpoints.agents.toolApproval.deny, ...rendered.endpoints.agents.toolApproval.ask];
  assert.ok(!approvalPatterns.some((p) => p.endsWith("_mcp_dispatch")));
  assert.ok(!rendered.mcpSettings.allowedAddresses.includes("127.0.0.1:8888"), "hindsight's loopback address must not survive");
});

test("every flag true (the homebase fixture) keeps every feature-gated server, but the dispatch one: its service is retired", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  for (const name of ["browser", "memory"]) {
    assert.ok(name in rendered.mcpServers, `mcpServers should carry "${name}"`);
  }
  assert.ok(!("dispatch" in rendered.mcpServers));
});

// --- retention -----------------------------------------------------------------

test("tenant.retention renders days into interface.temporaryChatRetention hours plus retentionMode", () => {
  const tenant = fixtureTenant();
  tenant.retention = { conversationsDays: 90, mode: "all" };
  const rendered = parseYaml(renderLibrechat(tenant));
  // LibreChat's unit is hours (fork's packages/data-provider/src/config.ts:2006); the
  // interface setting the issue calls "the matching one" is retentionMode
  // (config.ts:2009), and the fork falls back to temporaryChatRetention for regular chats
  // under mode `all` when generalChatRetention is unset
  // (packages/data-schemas/src/utils/tempChatRetention.ts:81-97).
  assert.equal(rendered.interface.temporaryChatRetention, 2160);
  assert.equal(rendered.interface.retentionMode, "all");
  assert.ok(!("generalChatRetention" in rendered.interface));
});

test("a tenant without retention renders neither temporaryChatRetention nor retentionMode", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.ok(!("temporaryChatRetention" in rendered.interface));
  assert.ok(!("retentionMode" in rendered.interface));
});

test("mode temporary keeps LibreChat's expiring-only semantics", () => {
  const tenant = fixtureTenant();
  tenant.retention = { conversationsDays: 1, mode: "temporary" };
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.equal(rendered.interface.temporaryChatRetention, 24);
  assert.equal(rendered.interface.retentionMode, "temporary");
});

// `tenant.spend` renders into LibreChat's `balance:` block. The key names are the
// fork's own `balanceSchema` (packages/data-provider/src/config.ts:2511-2524, branch
// `product`); a typo here is a container startup crash, so the shape is asserted literally.
test("a tenant with spend renders the balance block with LibreChat's own key names", () => {
  const tenant = fixtureTenant();
  tenant.spend = { perUser: { start: 50000, refill: 20000, interval: { value: 1, unit: "weeks" } } };
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.balance, {
    enabled: true,
    startBalance: 50000,
    autoRefillEnabled: true,
    refillAmount: 20000,
    refillIntervalValue: 1,
    refillIntervalUnit: "weeks",
  });
});

test("a tenant without spend renders no balance block (the homebase fixture is one)", () => {
  const rendered = parseYaml(renderLibrechat(fixtureTenant()));
  assert.ok(!("balance" in rendered), "omitting `spend` must omit `balance:` entirely, not null it");
});
test("an http server with `auth: none` renders requiresOAuth false, so an optional OAuth it advertises never asks anybody to sign in", () => {
  const tenant = fixtureTenant();
  tenant.servers = [
    { name: "docs-public", transport: { kind: "streamable-http", url: "https://docs.example.com/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "public", approval: { ask: [], deny: [] }, writeTools: [], askCalls: [] },
  ];
  const entry = parseYaml(renderLibrechat(tenant)).mcpServers["docs-public"];
  assert.equal(entry.requiresOAuth, false);
  assert.ok(!("headers" in entry) && !("oauth" in entry));
});
// `auth.kind: oauth-user` renders like the DCR arm (no client pair in the config) but
// asserts `requiresOAuth` explicitly, and carries a `scope` only when the tenant pins one.
test("an oauth-user server renders requiresOAuth with no static credential reference", () => {
  const tenant = fixtureTenant();
  tenant.servers = [
    {
      name: "gws",
      transport: { kind: "streamable-http", url: "http://127.0.0.1:8780/mcp" },
      auth: { kind: "oauth-user", clientIdRef: "GOOGLE_MCP_CLIENT_ID", clientSecretRef: "GOOGLE_MCP_CLIENT_SECRET" },
      chatMenu: true,
      timeout: 60000,
      identity: "acme-workspace",
      approval: { ask: [], deny: [] },
      askCalls: [],
      writeTools: [],
    },
  ];
  const rendered = parseYaml(renderLibrechat(tenant));
  const entry = rendered.mcpServers.gws;
  assert.equal(entry.requiresOAuth, true);
  assert.ok(!("headers" in entry));
  assert.ok(!("oauth" in entry), "no scope pinned means no oauth block at all: the DCR request asks for the AS's advertised set");
  // The refs are the SERVER's Google client and never reach this file; assert the whole render
  // is free of them, which is the acceptance line "a per-user server never carries a static
  // credential reference" at the granularity of the rendered document.
  assert.doesNotMatch(renderLibrechat(tenant), /GOOGLE_MCP_CLIENT/);
});

test("an oauth-user server with a pinned scope renders only that scope", () => {
  const tenant = fixtureTenant();
  tenant.servers = [
    {
      name: "gws",
      transport: { kind: "streamable-http", url: "http://127.0.0.1:8780/mcp" },
      auth: { kind: "oauth-user", clientIdRef: "GOOGLE_MCP_CLIENT_ID", clientSecretRef: "GOOGLE_MCP_CLIENT_SECRET", scope: "https://www.googleapis.com/auth/gmail.readonly" },
      chatMenu: true,
      timeout: 60000,
      identity: "acme-workspace",
      approval: { ask: [], deny: [] },
      askCalls: [],
      writeTools: [],
    },
  ];
  const entry = parseYaml(renderLibrechat(tenant)).mcpServers.gws;
  assert.deepEqual(entry.oauth, { scope: "https://www.googleapis.com/auth/gmail.readonly" });
  assert.equal(entry.requiresOAuth, true);
});

// A voice that opts into intent labels needs the `tool_intents` capability, and listing
// capabilities REPLACES LibreChat's defaults: the list must therefore still carry `tools` and
// `deferred_tools`, the two whose absence once made every MCP tool unavailable (2026-09-11).
test("a describeIntent voice adds tool_intents to a full capability list; without one the key is absent", () => {
  const without = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(without.endpoints.agents.capabilities, undefined);

  const tenant = fixtureTenant();
  tenant.voices[0].describeIntent = true;
  const { capabilities } = parseYaml(renderLibrechat(tenant)).endpoints.agents;
  assert.ok(capabilities.includes("tool_intents"));
  for (const kept of ["tools", "deferred_tools", "subagents", "skills"]) {
    assert.ok(capabilities.includes(kept), `${kept} must survive the replacement`);
  }
});

// A memory server declared `scope: user` mounts ONE bank whose name the head fills in per user.
function perUserMemory(url = "http://127.0.0.1:8333/mcp/homebase/") {
  const tenant = fixtureTenant();
  tenant.servers = tenant.servers.map((s) => (s.name === "memory" ? { ...s, scope: "user", transport: { ...s.transport, url } } : s));
  return tenant;
}

test("a per-user memory server renders the bank as the placeholder in the mount's path", () => {
  const rendered = parseYaml(renderLibrechat(perUserMemory()));
  assert.equal(rendered.mcpServers.memory.url, "http://127.0.0.1:8333/mcp/{{VERA_USER_BANK}}/");
});

test("a per-user memory server on a multi-bank endpoint is refused: the model could name any bank", () => {
  assert.throws(() => renderLibrechat(perUserMemory("http://127.0.0.1:8333/mcp/")), /single bank/);
});

test("a memory mount sends the head's gate key and nothing of its voice: the gate learns the voice from the agent, not from a header", () => {
  const { mcpServers } = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(mcpServers.memory.headers.Authorization, "Bearer ${MEMORY_GATE_KEY}");
  assert.ok(!("X-Memory-Tags" in mcpServers.memory.headers), "a personal server sends no tags: the client voice's are added by the gate");
  assert.doesNotMatch(renderLibrechat(fixtureTenant()), /client:acme/, "the client of a voice is not rendered anywhere in the head's config");
  assert.doesNotMatch(renderLibrechat(fixtureTenant()), /HINDSIGHT_API_KEY/);
  assert.deepEqual(Object.keys(mcpServers).filter((name) => /memory/.test(name)), ["memory", "team-memory"], "one server per memory role, whatever the voices");
});

test("the group memory mount names its author by the verified user's key", () => {
  const { mcpServers } = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(mcpServers["team-memory"].headers.Authorization, "Bearer ${MEMORY_GATE_KEY}");
  assert.equal(mcpServers["team-memory"].headers["X-Memory-Tags"], "by:{{VERA_USER_KEY}}");
});

test("the group memory goes through the unclassified gate: reads allowed, the rest asks, with no word of who reads it in the one reason every call shares", () => {
  const approval = parseYaml(renderLibrechat(fixtureTenant())).endpoints.agents.toolApproval;
  assert.equal(approval.mode, "default");
  for (const read of ["recall", "reflect", "list_memories", "get_memory"]) assert.ok(approval.allow.includes(`${read}_mcp_team-memory`), read);
  assert.ok(!approval.allow.includes("*_mcp_team-memory"));
  assert.doesNotMatch(approval.reason, /group memory|shared with everyone/);
});

test("only the group memory mount carries `groupMemory`, which the approval card reads to say a write is shared", () => {
  const { mcpServers } = parseYaml(renderLibrechat(fixtureTenant()));
  assert.equal(mcpServers["team-memory"].groupMemory, true);
  for (const [name, entry] of Object.entries(mcpServers)) if (name !== "team-memory") assert.ok(!("groupMemory" in entry), name);
});

test("a group memory server renders the url as the tenant wrote it", () => {
  assert.equal(parseYaml(renderLibrechat(fixtureTenant())).mcpServers["team-memory"].url, "http://127.0.0.1:8333/mcp/team-homebase/");
});

// What the head writes into the USER and ADMIN documents at every start from `interface` (`updateInterfacePermissions`, `packages/api/src/app/permissions.ts`): a permission type
// is written only when the config names it (`hasExplicitConfig`), and AGENTS and SCHEDULES write their CREATE only when the object has the key. `schedules` counts only when
// it names `use` or `create`; its boolean form is the runtime stop. This is that rule for the bits `sync-roles` also owns.
function bitsTheHeadStartWrites(config) {
  const out = {};
  const put = (type, bit, value) => { if (value !== undefined) (out[type] ??= {})[bit] = value; };
  const flag = (value) => (typeof value === "boolean" ? value : value?.use);
  if (config.agents !== undefined) {
    put("AGENTS", "USE", flag(config.agents));
    if (typeof config.agents === "object" && "create" in config.agents) put("AGENTS", "CREATE", config.agents.create);
  }
  if (config.mcpServers !== undefined) put("MCP_SERVERS", "USE", flag(config.mcpServers));
  if (config.skills !== undefined) put("SKILLS", "USE", flag(config.skills));
  if (config.webSearch !== undefined) put("WEB_SEARCH", "USE", config.webSearch);
  if (config.memories !== undefined) put("MEMORIES", "USE", config.memories);
  if (config.sharedLinks !== undefined) put("SHARED_LINKS", "CREATE", typeof config.sharedLinks === "object" ? config.sharedLinks.create : config.sharedLinks);
  if (config.peoplePicker !== undefined) {
    put("PEOPLE_PICKER", "VIEW_USERS", config.peoplePicker.users);
    put("PEOPLE_PICKER", "VIEW_ROLES", config.peoplePicker.roles);
  }
  if (typeof config.schedules === "object" && config.schedules != null && (config.schedules.use !== undefined || config.schedules.create !== undefined)) {
    put("SCHEDULES", "USE", config.schedules.use);
    put("SCHEDULES", "CREATE", config.schedules.create);
  }
  return out;
}

test("a head start leaves the member role as the role sync wrote it: the interface writes no bit that sync-roles states differently", () => {
  const base = fixtureTenant();
  const variants = {
    "the fixture": base,
    "member without agents, schedules, skills or memory": { ...structuredClone(base), access: { ...base.access, member: { sections: ["files", "connections"] } } },
    "personal agents, member with every section": { ...structuredClone(base), access: { ...base.access, agents: "personal", member: {} } },
  };
  for (const [name, tenant] of Object.entries(variants)) {
    const written = bitsTheHeadStartWrites(parseYaml(renderLibrechat(tenant)).interface);
    const stated = sectionPermissions(tenant, tenant.access?.member ?? {});
    for (const [type, bits] of Object.entries(written)) {
      for (const [bit, value] of Object.entries(bits)) {
        assert.equal(stated[type]?.[bit], value, `${name}: the head start writes ${type}.${bit}=${value}, the role sync says ${stated[type]?.[bit]}`);
      }
    }
  }
  // The three bits of the card are not written at all, so a start cannot flip them.
  const written = bitsTheHeadStartWrites(parseYaml(renderLibrechat(base)).interface);
  assert.equal(written.AGENTS?.CREATE, undefined);
  assert.equal(written.SCHEDULES, undefined);
  assert.equal(written.WEB_SEARCH, undefined);
  // And the schedules stay on at runtime: the object is there, with no `use: false`.
  assert.equal(typeof parseYaml(renderLibrechat(base)).interface.schedules, "object");
  assert.notEqual(parseYaml(renderLibrechat(base)).interface.schedules.use, false);
});
