import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { doorKeys, REPO_DOOR_TOOL_KEY } from "./auto-eager.mjs";
import { serviceGate } from "./service-servers.mjs";
import { featureOf, parseTenantText } from "./tenant.mjs";
import { identityServers } from "./access-export.mjs";

const FIXTURE = readFileSync(new URL("./tenant.homebase.fixture.yaml", import.meta.url), "utf8");

/** The fixture with code reading on, and whatever `change` does to it. */
function tenant(change = () => {}) {
  const file = parse(FIXTURE);
  file.features.settings = true;
  file.features.codeReader = true;
  file.credentials.SETTINGS_API_KEY = "settings.token";
  file.credentials.CODE_READER_API_KEY = "code-reader.token";
  change(file);
  return parseTenantText(stringify(file));
}
const mounting = (loaded) => loaded.voices.filter((voice) => voice.servers.includes("code-reader")).map((voice) => voice.id);

test("turning code reading on mounts its server on the voices, with no line of the file naming it", () => {
  const loaded = tenant();
  const server = loaded.servers.find((each) => each.name === "code-reader");
  assert.equal(server.transport.url, "http://127.0.0.1:8337/mcp");
  assert.equal(featureOf(server), "codeReader");
  assert.deepEqual(serviceGate(server), {});
  assert.equal(identityServers(loaded)["code-reader"], "code-read");
  assert.deepEqual(mounting(loaded), loaded.voices.map((voice) => voice.id));
  assert.deepEqual(doorKeys(loaded.voices[0]), [REPO_DOOR_TOOL_KEY]);

  const off = tenant((file) => {
    file.features.codeReader = false;
  });
  assert.ok(!off.servers.some((each) => each.name === "code-reader"));
  assert.deepEqual(mounting(off), []);
});

test("where projects are a service, only the voices that work with them get the reader, on its own port", () => {
  const loaded = tenant((file) => {
    file.features.projects = true;
    file.credentials.PROJECTS_API_KEY = "projects.token";
    file.codeReader = { port: 8399 };
    const { healthcheck: _, ...watch } = file.servers.find((each) => each.name === "watch");
    file.servers.push({ ...watch, name: "projects", transport: { kind: "streamable-http", url: "http://127.0.0.1:8335/mcp" }, auth: { ...watch.auth, ref: "PROJECTS_API_KEY" }, healthcheck: { tool: "list_projects", args: {} } });
    file.voices[0].servers.push("projects");
  });
  assert.deepEqual(mounting(loaded), ["chat"]);
  assert.equal(loaded.servers.at(-1).transport.url, "http://127.0.0.1:8399/mcp");
});

test("a file that declares the server says itself who gets it, and a connector of the same name is not the reader", () => {
  const declared = tenant((file) => {
    file.servers.push({ name: "code-reader", transport: { kind: "streamable-http", url: "http://127.0.0.1:8337/mcp" }, auth: { kind: "header", header: "Authorization", ref: "CODE_READER_API_KEY", scheme: "Bearer" }, chatMenu: false, timeout: 60000, identity: "homebase" });
    file.voices[1].servers.push("code-reader");
  });
  assert.deepEqual(mounting(declared), [declared.voices[1].id]);

  const theirs = tenant((file) => {
    file.servers.push({ name: "code-reader", transport: { kind: "streamable-http", url: "https://example.com/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "homebase" });
    file.voices[0].servers.push("code-reader");
  });
  const server = theirs.servers.find((each) => each.name === "code-reader");
  assert.equal(featureOf(server), undefined);
  assert.equal(serviceGate(server), null);
  assert.equal(identityServers(theirs)["code-reader"], undefined);
});

test("a voice may narrow the mounted reader by deny and keep, and only while the reading is on", () => {
  const narrowed = tenant((file) => {
    file.voices[0].deny = { ...file.voices[0].deny, "code-reader": ["repo_history"] };
  });
  assert.deepEqual(narrowed.voices[0].deny["code-reader"], ["repo_history"]);
  assert.throws(
    () =>
      tenant((file) => {
        file.features.codeReader = false;
        file.voices[0].deny = { ...file.voices[0].deny, "code-reader": ["repo_history"] };
      }),
    /names undefined server "code-reader"/,
  );
});
