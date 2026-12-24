import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parse as parseYaml } from "yaml";
import { appsSandbox } from "./apps-host.mjs";
import { composeTenant } from "../install/fixture.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { renderEnv } from "../render/render-env.mjs";

const PRIVATE = { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"] };
const at = (ingress, domain = "vera.example.test") => appsSandbox({ domain, deploy: { ingress } });

test("the second name is apps.<domain> unless the install names another, and Apps are on only where it is served", () => {
  assert.deepEqual(at(undefined), { host: "apps.vera.example.test", on: true });
  assert.deepEqual(at({ kind: "acme" }, "vera.example.test."), { host: "apps.vera.example.test", on: true });
  assert.deepEqual(at({ kind: "internal" }), { host: "apps.vera.example.test", on: true });
  assert.deepEqual(at({ kind: "acme", appsHost: "views.example.test" }), { host: "views.example.test", on: true });
  // Somebody else's certificate or proxy: off until the operator says the name is served.
  for (const ingress of [PRIVATE, { kind: "none" }]) {
    assert.deepEqual(at(ingress), { host: "apps.vera.example.test", on: false });
    assert.deepEqual(at({ ...ingress, appsHost: "apps.vera.example.test" }), { host: "apps.vera.example.test", on: true });
  }
  assert.equal(at({ kind: "tunnel" }), null);
  // An address has no names under it.
  assert.equal(at({ kind: "internal" }, "10.0.1.5"), null);
});

test("a named apps host is refused behind a tunnel and when it is one of the head's own names", () => {
  assert.equal(composeTenant({ ingress: { kind: "acme", appsHost: "views.example.test" } }).deploy.ingress.appsHost, "views.example.test");
  assert.throws(() => composeTenant({}, (t) => (t.deploy.ingress = { kind: "tunnel", tunnelTokenRef: "CREDS_KEY", appsHost: "views.example.test" })), /not used with kind "tunnel"/);
  assert.throws(() => composeTenant({}, (t) => (t.deploy.ingress = { kind: "acme", appsHost: "Vera.example.test" })), /one of the head's own names/);
  assert.throws(() => composeTenant({ ingress: { kind: "acme", appsHost: "https://views.example.test" } }), /hostname/);
});

test("the head is pointed at the sandbox page and told who may frame it, and says nothing of Apps where they are off", () => {
  const on = composeTenant({ features: "minimal" });
  const yaml = parseYaml(renderLibrechat(on));
  assert.equal(yaml.mcpSettings.apps, true);
  assert.deepEqual(yaml.mcpAppSandbox, { url: "https://apps.vera.example.test/api/mcp/sandbox" });
  assert.match(renderEnv(on), /^MCP_SANDBOX_FRAME_ANCESTORS=https:\/\/vera\.example\.test$/m);

  for (const ingress of [PRIVATE, { kind: "none" }, { kind: "tunnel" }]) {
    const off = composeTenant({ features: "minimal", ingress });
    const config = parseYaml(renderLibrechat(off));
    // Absent, never false: false would also stop the legacy HTML resources.
    assert.ok(!("apps" in config.mcpSettings), ingress.kind);
    assert.ok(!("mcpAppSandbox" in config), ingress.kind);
    assert.doesNotMatch(renderEnv(off), /MCP_SANDBOX_FRAME_ANCESTORS/);
  }
});

// What makes a name under the head's own site safe is that the view inside the sandbox page is opaque. The fork's page is run here against a stand-in
// document and asked for every capability: the frame it builds must never get the origin.
test("the sandbox page never gives the view its origin, whatever the view asks for", () => {
  const html = readFileSync(new URL("../../apps/librechat/client/public/mcp-sandbox.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*)<\/script>\s*<\/body>/.exec(html)[1];
  const asked = "allow-same-origin allow-top-navigation allow-popups allow-popups-to-escape-sandbox allow-scripts allow-forms allow-pointer-lock";
  const sandboxOf = (requested) => {
    const attributes = {};
    let receive;
    const parent = { postMessage() {} };
    const window = { parent, location: { search: "?parentOrigin=https://vera.example.test" }, addEventListener: (_, fn) => (receive = fn), __MCP_SANDBOX_CSP_APPLIED: true, __MCP_VIEW_CSP: "default-src 'none'" };
    const frame = { style: {}, setAttribute: (name, value) => (attributes[name] = value), addEventListener() {} };
    const document = { createElement: (tag) => (tag === "iframe" ? frame : { outerHTML: "" }), body: { appendChild() {} } };
    vm.runInNewContext(script, { window, document, URL, URLSearchParams, crypto, setInterval: () => 0, clearInterval() {}, console });
    receive({ source: parent, origin: "https://vera.example.test", data: { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: { html: "<p>view</p>", sandbox: requested } } });
    return attributes.sandbox.split(" ");
  };
  for (const requested of [asked, "allow-same-origin", undefined]) assert.ok(!sandboxOf(requested).includes("allow-same-origin"), String(requested));
  assert.deepEqual(sandboxOf(asked), ["allow-scripts", "allow-forms", "allow-pointer-lock"]);
});
