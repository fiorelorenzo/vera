import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderLibrechat } from "./render-librechat.mjs";
import { identityServers } from "../tenant/access-export.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function homebase(mutate) {
  const dir = mkdtempSync(join(tmpdir(), "render-access-"));
  const raw = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  mutate?.(raw);
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the watch mount carries the identity placeholder the head fills per request, and no other mount does", () => {
  const tenant = homebase();
  const servers = parseYaml(renderLibrechat(tenant)).mcpServers;
  const signed = identityServers(tenant);
  assert.equal(signed.watch, "watch");
  assert.equal(servers.dispatch, undefined, "the dispatch server is retired: the head is not given a mount nobody serves");
  for (const [name, entry] of Object.entries(servers)) {
    assert.equal(entry.headers?.["x-vera-identity"], signed[name] ? `{{VERA_IDENTITY:${signed[name]}}}` : undefined, name);
  }
  assert.match(servers.watch.headers.Authorization, /WATCH_API_KEY/, "the bearer is still there beside it");
});

test("the pages and artifacts mounts carry the placeholder for their own audience", () => {
  const mount = (name, port, ref, tool, writeTools) => ({ name, chatMenu: false, timeout: 60000, identity: "example-user", transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` }, auth: { kind: "header", header: "Authorization", ref, scheme: "Bearer" }, healthcheck: { tool, args: {} }, writeTools });
  const build = () => {
    const tenant = homebase((t) => {
      t.features.pages = true;
      t.features.artifacts = true;
      t.credentials.PAGES_API_KEY = "pages.token";
      t.credentials.ARTIFACTS_API_KEY = "artifacts.token";
      t.servers.push(mount("pages", 8325, "PAGES_API_KEY", "page_list", ["page_create", "page_edit", "page_delete", "page_restore"]), mount("artifacts", 8327, "ARTIFACTS_API_KEY", "list_artifacts", ["close_artifact"]));
      t.voices[0].servers.push("pages", "artifacts");
    });
    return tenant;
  };
  const servers = parseYaml(renderLibrechat(build())).mcpServers;
  assert.equal(servers.pages.headers["x-vera-identity"], "{{VERA_IDENTITY:pages}}");
  assert.equal(servers.artifacts.headers["x-vera-identity"], "{{VERA_IDENTITY:artifacts}}");
  assert.match(servers.pages.headers.Authorization, /PAGES_API_KEY/, "the bearer is still there beside it");
});


test("a server named skills is signed for the skills audience, and its mount carries the placeholder for it", () => {
  const tenant = homebase((t) => {
    t.features.skills = true;
    t.skills = { repo: "example-org/skills" };
    t.credentials.SKILLS_API_KEY = "skills.token";
    t.servers.push({ name: "skills", chatMenu: false, timeout: 60000, identity: "example-user", transport: { kind: "streamable-http", url: "http://127.0.0.1:8323/mcp" }, auth: { kind: "header", header: "Authorization", ref: "SKILLS_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "skills_list", args: {} }, writeTools: ["skill_save"] });
    t.voices[0].servers.push("skills");
  });
  assert.equal(identityServers(tenant).skills, "skills");
  const servers = parseYaml(renderLibrechat(tenant)).mcpServers;
  assert.equal(servers.skills.headers["x-vera-identity"], "{{VERA_IDENTITY:skills}}");
  assert.match(servers.skills.headers.Authorization, /SKILLS_API_KEY/, "the bearer is still there beside it");
});

test("the websearch mount carries the placeholder for its own audience: `web_research` acts as the signed-in person", () => {
  const tenant = homebase((t) => {
    t.credentials.WEBSEARCH_API_KEY = "websearch.token";
    t.servers.push({ name: "websearch", chatMenu: false, timeout: 600000, identity: "example-user", transport: { kind: "streamable-http", url: "http://127.0.0.1:8320/mcp" }, auth: { kind: "header", header: "Authorization", ref: "WEBSEARCH_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "web_fetch", args: { url: "https://example.com/" } } });
  });
  assert.equal(identityServers(tenant).websearch, "websearch");
  const entry = parseYaml(renderLibrechat(tenant)).mcpServers.websearch;
  assert.equal(entry.headers["x-vera-identity"], "{{VERA_IDENTITY:websearch}}");
  assert.match(entry.headers.Authorization, /WEBSEARCH_API_KEY/);
});
