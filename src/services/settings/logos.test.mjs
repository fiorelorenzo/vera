// LOR-785 over the service's own HTTP: who gets a logo, from where, and that nothing leaves except to the site or server it belongs to.
// `https.request` is replaced by an in-process web (the same stand-in for the connector test and the logos), which asks the request's own
// `lookup` before it answers, as a socket does: a name the policy refuses is never reached, and every request it does answer is logged.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { ADMIN, EDITOR, NOBODY, READER, makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";
import { png } from "./image-fixtures.mjs";

const KEY = "k".repeat(40);
const IDENTITIES = { admin: ADMIN, editor: EDITOR, reader: READER, nobody: NOBODY };
const CONNECTOR_KEY = randomBytes(16).toString("hex");
const PLAIN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
const FAVICON = Buffer.concat([png(32, 32), Buffer.from("x")]);

/** `routes`: `"METHOD host/path"` to `{ status?, type, body }`. `seen` is every request answered, as `"METHOD host/path"`, with the key it carried. */
function fakeWeb(routes, { seen = [] } = {}) {
  const transport = (url, opts, cb) => {
    const req = new EventEmitter();
    req.destroy = (err) => {
      if (err) setImmediate(() => req.emit("error", err));
    };
    req.end = (payload) => {
      opts.lookup(url.hostname, { all: true }, (err) => {
        if (err) return req.emit("error", err);
        const method = opts.method ?? "POST";
        const message = payload ? JSON.parse(payload) : null;
        const key = `${method} ${url.host}${url.pathname}`;
        seen.push({ key, jsonrpc: message?.method, authorization: opts.headers.authorization, cookie: opts.headers.cookie });
        const route = routes[`${method} ${url.host}${url.pathname}`] ?? (message ? routes[`POST ${url.host}`] : undefined);
        const reply = typeof route === "function" ? route(message) : route;
        const res = new Readable({ read() {} });
        res.statusCode = reply?.status ?? (reply ? 200 : 404);
        res.headers = { "content-type": reply?.type ?? "text/plain", ...(message?.method === "initialize" ? { "mcp-session-id": "s1" } : {}) };
        cb(res);
        if (reply?.body !== undefined) res.push(reply.body);
        res.push(null);
        return undefined;
      });
    };
    return req;
  };
  return { transport, seen };
}

const mcp = (serverInfo) => ({ type: "application/json", body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo } }) });

const fakeBrowsers = (profiles) => ({
  async list() {
    return { profiles };
  },
});
const profile = (name, slot, services = []) => ({ name, up: false, cdpUrl: `http://127.0.0.1:939${slot}`, slot, purpose: `${name} purpose`, services, pinned: false });

/**
 * The fixture's three Linear connectors are the real service's (`mcp.linear.app`), which now wears the product's own mark with no request: unless `asIs`, they are
 * pointed at a custom address (`mcp.crm.example.com`), so what these tests prove is what a connector of an unknown service gets. `servers` is YAML appended to the fixture's list.
 */
const CUSTOM_ADDRESS = "https://mcp.crm.example.com/mcp";
const CREDENTIALS = ["CHARGEBEE_ACME_API_KEY: chargebee-acme.pat", "STRIPE_ACME_API_KEY: stripe-acme.pat", "OPENWA_API_KEY: openwa.token", "TELEGRAM_MCP_TOKEN: telegram.token"];
const insertServers = (text, servers) => text.replace("  - name: staffhub-acme\n", `${servers}\n  - name: staffhub-acme\n`).replace("\ncredentials:\n", `\ncredentials:\n  ${CREDENTIALS.join("\n  ")}\n`);
async function start(t, { routes = {}, resolveHost, browsers, memberConnectors, asIs = false, servers } = {}) {
  const web = fakeWeb(routes);
  const tenantText = (text) => {
    const moved = asIs ? text : text.replaceAll("https://mcp.linear.app/mcp", CUSTOM_ADDRESS);
    return servers ? insertServers(moved, servers) : moved;
  };
  const s = await makeSettings({ tenantText, connectorTransport: web.transport, ...(resolveHost ? { resolveHost } : {}), ...(browsers ? { browserProfilesFor: () => browsers } : {}) });
  if (memberConnectors) {
    // The built-in member role (everyone in no declared role) is given these connectors only.
    const file = join(s.dir, "tenant.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("access:\n  owner: sam@example.com\n", `access:\n  owner: sam@example.com\n  member:\n    connectors: [${memberConnectors.join(", ")}]\n`));
  }
  const server = createServer({
    settings: s.settings,
    bearer: () => KEY,
    identify: (headers) => (IDENTITIES[headers["x-assistant-identity"]] ? { ok: true, caller: IDENTITIES[headers["x-assistant-identity"]] } : { ok: false, status: 401, reason: "the request names nobody" }),
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, identity = "admin" } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, "x-assistant-identity": identity, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, bytes };
  };
  const saveKey = (ref = "LINEAR_STUDIO_API_KEY") => call(`/v1/credentials/${ref}`, { method: "PUT", body: { value: CONNECTOR_KEY } });
  return { s, call, web, saveKey };
}

const hosts = (web) => [...new Set(web.seen.map((r) => r.key.split(" ")[1].split("/")[0]))];

test("a connector's logo is the icon its server declares, asked for with the saved key at its own address only, and served as an inert picture", async (t) => {
  const { call, web, saveKey } = await start(t, {
    routes: { "POST mcp.crm.example.com": mcp({ name: "linear", version: "1", icons: [{ src: "https://mcp.crm.example.com/mark.svg", mimeType: "image/svg+xml" }] }), "GET mcp.crm.example.com/mark.svg": { type: "image/svg+xml", body: PLAIN_SVG } },
  });
  assert.equal((await saveKey()).status, 200);
  const res = await call("/v1/logos/connector/linear-studio");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.equal(res.bytes.toString(), PLAIN_SVG);
  assert.deepEqual(hosts(web), ["mcp.crm.example.com"], "the log of everything that left: the connector's own host");
  assert.deepEqual(web.seen.filter((r) => r.jsonrpc).map((r) => [r.jsonrpc, r.authorization]), [["initialize", `Bearer ${CONNECTOR_KEY}`]], "one handshake, with the key, and no tools/list");
  assert.ok(web.seen.filter((r) => !r.jsonrpc).every((r) => r.authorization === undefined && r.cookie === undefined), "the key never goes with a fetch of a picture");
  assert.equal((await call("/v1/logos/connector/linear-studio")).status, 200);
  assert.equal(web.seen.length, 2, "remembered: the second request asked nobody");
});

test("a server that declares no icon, or has no key saved, or is signed in to by each person: its host's favicon", async (t) => {
  const routes = { "POST mcp.crm.example.com": mcp({ name: "linear", version: "1" }), "GET mcp.crm.example.com/": { type: "text/html", body: "<html>no icon</html>" }, "GET mcp.crm.example.com/favicon.ico": { type: "image/x-icon", body: FAVICON }, "GET meetings.example.com/favicon.ico": { type: "image/png", body: FAVICON } };
  let { call, web, saveKey } = await start(t, { routes });
  await saveKey();
  let res = await call("/v1/logos/connector/linear-studio");
  assert.deepEqual([res.status, res.headers.get("content-type")], [200, "image/png"]);
  assert.deepEqual(web.seen.map((r) => r.key), ["POST mcp.crm.example.com/mcp", "GET mcp.crm.example.com/", "GET mcp.crm.example.com/favicon.ico"]);

  ({ call, web } = await start(t, { routes }));
  res = await call("/v1/logos/connector/linear-studio");
  assert.equal(res.status, 200);
  assert.ok(web.seen.every((r) => r.jsonrpc === undefined), "no key saved: the server is not asked for a handshake");

  ({ call, web } = await start(t, { routes }));
  res = await call("/v1/logos/connector/meetings");
  assert.equal(res.status, 200);
  assert.deepEqual([...new Set(web.seen.map((r) => r.key.split(" ")[1].split("/")[0]))], ["meetings.example.com"]);
  assert.ok(web.seen.every((r) => r.jsonrpc === undefined), "a connector each person signs in to is not asked for a handshake from here");
});

test("LOR-935: a browser mount wears Chrome's mark, whatever the profile is called, and costs no request", async (t) => {
  const { call, web } = await start(t, { routes: {} });
  const before = web.seen.length;
  const res = await call("/v1/logos/connector/browser");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml");
  assert.match(res.bytes.toString(), /#EA4335/i, "the four-colour Chrome ring");
  assert.equal(web.seen.length, before);
});

test("LOR-935: a logo the tenant gave a server wins over every other mark, and a file that is not a plain drawing or leaves the folder is ignored", async (t) => {
  const { call, s, saveKey } = await start(t, {
    servers: `  - name: crm-hub
    transport: { kind: streamable-http, url: "https://mcp.slack.com/mcp" }
    auth: { kind: none }
    chatMenu: false
    timeout: 60000
    identity: hub
    logo: brand/logos/hub.svg
  - name: crm-script
    transport: { kind: streamable-http, url: "https://mcp.crm.example.com/mcp" }
    auth: { kind: none }
    chatMenu: false
    timeout: 60000
    identity: hub
    logo: brand/logos/script.svg`,
  });
  await saveKey();
  const dir = s.tenantDir ?? s.dir;
  assert.ok(dir, "the harness exposes the tenant directory");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(`${dir}/brand/logos`, { recursive: true });
  writeFileSync(`${dir}/brand/logos/hub.svg`, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="2" height="2" fill="#123456"/></svg>');
  writeFileSync(`${dir}/brand/logos/script.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const res = await call("/v1/logos/connector/crm-hub");
  assert.equal(res.status, 200);
  assert.match(res.bytes.toString(), /#123456/, "the tenant's file, though the address is Slack's");
  assert.equal((await call("/v1/logos/connector/crm-script")).status, 404, "an unsafe file is no logo and the unknown address has none");
});

test("no logo anywhere is a 404 (the page draws a letter mark), and so is a connector that is not the person's to see or has no outside address", async (t) => {
  const { call, web, saveKey } = await start(t, { routes: { "POST mcp.crm.example.com": mcp({ name: "linear", version: "1" }) } });
  await saveKey();
  assert.equal((await call("/v1/logos/connector/linear-studio")).status, 404, "nothing declared and no favicon");
  const before = web.seen.length;
  for (const name of ["dispatch", "memory", "not-there", "websearch"]) assert.equal((await call(`/v1/logos/connector/${name}`)).status, 404, name);
  assert.equal((await call("/v1/logos/connector/..%2Fstate")).status, 404);
  assert.equal((await call("/v1/logos/connector/")).status, 404);
  assert.equal(web.seen.length, before, "the installation's own services and names that are not connectors cost no request");
});

test("a person gets a connector's logo only where they may see the connector", async (t) => {
  const { call, web } = await start(t, { memberConnectors: ["meetings"], routes: { "GET mcp.crm.example.com/favicon.ico": { type: "image/png", body: FAVICON }, "GET meetings.example.com/favicon.ico": { type: "image/png", body: FAVICON } } });
  assert.equal((await call("/v1/logos/connector/linear-studio", { identity: "reader" })).status, 200, "a holder of settings.read sees the Connectors area");
  assert.equal((await call("/v1/logos/connector/meetings", { identity: "nobody" })).status, 200, "a person whose role lets them use it sees it");
  assert.equal((await call("/v1/logos/connector/linear-studio", { identity: "nobody" })).status, 404, "somebody the roles give nothing of it: not even that it exists");
  assert.equal((await call("/v1/logos/connector/linear-studio", { identity: "forged" })).status, 401);
  assert.ok(web.seen.length > 0);
  const seen = web.seen.length;
  await call("/v1/logos/connector/linear-studio", { identity: "nobody" });
  assert.equal(web.seen.length, seen);
});

for (const [what, answer] of [
  ["private", ["10.0.0.9"]],
  ["loopback", ["127.0.0.1"]],
  ["link-local", ["169.254.169.254"]],
  ["IPv6 loopback", ["::1"]],
  ["mixed with a private answer", ["93.184.216.34", "172.16.0.4"]],
]) {
  test(`a connector whose name resolves to ${what} addresses gets no logo and nothing is sent to it`, async (t) => {
    const { call, web, saveKey } = await start(t, { resolveHost: async () => answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })), routes: { "POST mcp.crm.example.com": mcp({ name: "x", version: "1", icons: [{ src: "https://mcp.crm.example.com/i.png" }] }), "GET mcp.crm.example.com/favicon.ico": { type: "image/png", body: FAVICON } } });
    await saveKey();
    assert.equal((await call("/v1/logos/connector/linear-studio")).status, 404);
    assert.deepEqual(web.seen, [], "the key stays home");
  });
}

test("a profile's site logo: the favicon of a site it is signed in to, for the person who manages the profile, and nothing else", async (t) => {
  const browsers = fakeBrowsers([profile("main", 1, ["gitlab:octo", "openai:a@example.com", "locize:acme"]), profile("studio", 4, ["linear:team"]), profile("other", 7, ["gitlab"])]);
  const { call, web } = await start(t, { browsers, routes: { "GET gitlab.com/": { type: "text/html", body: '<link rel="icon" href="/fav.png" sizes="64x64">' }, "GET gitlab.com/fav.png": { type: "image/png", body: FAVICON }, "GET openai.com/favicon.ico": { type: "image/png", body: FAVICON } } });

  const listed = await call("/v1/browsers");
  assert.deepEqual(JSON.parse(listed.bytes.toString()).profiles[0].accounts, [{ label: "GitLab", host: "gitlab.com" }, { label: "OpenAI (a@example.com)", host: "openai.com" }, { label: "Locize", host: null }]);

  const ok = await call("/v1/logos/site/main/gitlab.com");
  assert.deepEqual([ok.status, ok.headers.get("content-type"), ok.headers.get("x-content-type-options")], [200, "image/png", "nosniff"]);
  assert.deepEqual(hosts(web), ["gitlab.com"]);

  const before = web.seen.length;
  for (const path of ["/v1/logos/site/main/example.org", "/v1/logos/site/main/evil.example.net", "/v1/logos/site/main/localhost", "/v1/logos/site/main/127.0.0.1", "/v1/logos/site/main/GitLab.com", "/v1/logos/site/studio/gitlab.com", "/v1/logos/site/other/gitlab.com", "/v1/logos/site/missing/gitlab.com", "/v1/logos/site/main"]) {
    assert.equal((await call(path)).status, 404, path);
  }
  assert.equal((await call("/v1/logos/site/main/gitlab.com", { identity: "reader" })).status, 404, "a reader manages no profile: none of its sites");
  assert.equal((await call("/v1/logos/site/main/gitlab.com", { identity: "nobody" })).status, 404);
  assert.equal(web.seen.length, before, "the install was never asked to fetch a host the profile's list does not show");
});

test("a site whose name resolves inside the machine gets no logo and no request", async (t) => {
  const browsers = fakeBrowsers([profile("main", 1, ["gitlab:octo"])]);
  const { call, web } = await start(t, { browsers, resolveHost: async () => [{ address: "192.168.1.20", family: 4 }], routes: { "GET gitlab.com/favicon.ico": { type: "image/png", body: FAVICON } } });
  assert.equal((await call("/v1/logos/site/main/gitlab.com")).status, 404);
  assert.deepEqual(web.seen, []);
});

test("a harness with no browsers has no site logos", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("/v1/logos/site/main/gitlab.com")).status, 404);
});

test("a site the product ships a logo for is answered from the product's own file, for any profile, with no request leaving", async (t) => {
  const { call, web } = await start(t, { browsers: fakeBrowsers([profile("main", 1)]), routes: {} });
  for (const host of ["google.com", "github.com", "linear.app", "linkedin.com", "x.com", "microsoft.com"]) {
    for (const name of ["main", "not-made-yet"]) {
      const res = await call(`/v1/logos/site/${name}/${host}`);
      assert.deepEqual([res.status, res.headers.get("content-type"), res.headers.get("x-content-type-options")], [200, "image/svg+xml", "nosniff"], `${name} ${host}`);
      assert.match(res.bytes.toString(), /^<svg /);
    }
  }
  assert.equal((await call("/v1/logos/site/main/github.com", { identity: "nobody" })).status, 404, "the same people ask");
  assert.deepEqual(web.seen, [], "nothing was fetched");
});

/** The services of the live tenant's shape the fixture does not carry, and the installation's own hosted containers (loopback addresses, a hosted kind). */
const SERVICES = `
  - name: wispr-flow
    transport:
      kind: streamable-http
      url: https://api.wisprflow.ai/connect/mcp
    auth:
      kind: oauth
    chatMenu: false
    timeout: 60000
    identity: sam

  - name: chargebee-acme
    transport:
      kind: streamable-http
      url: https://acme-test.mcp.eu.chargebee.com/v1/mcp
    auth:
      kind: header
      header: Authorization
      ref: CHARGEBEE_ACME_API_KEY
      scheme: Bearer
    chatMenu: false
    timeout: 60000
    identity: acme

  - name: stripe-acme
    transport:
      kind: streamable-http
      url: https://mcp.stripe.com/
    auth:
      kind: header
      header: Authorization
      ref: STRIPE_ACME_API_KEY
      scheme: Bearer
    chatMenu: false
    timeout: 60000
    identity: acme

  - name: slack-lookalike
    transport:
      kind: streamable-http
      url: https://mcp.slack.com.crm.example.com/mcp
    auth:
      kind: oauth
    chatMenu: false
    timeout: 60000
    identity: sam

  - name: openwa
    transport:
      kind: streamable-http
      url: http://127.0.0.1:2785/mcp
    auth:
      kind: header
      header: Authorization
      ref: OPENWA_API_KEY
      scheme: Bearer
    hosted:
      kind: openwa
      account: admin
      adminKeyFile: openwa-admin.key
    chatMenu: false
    timeout: 60000
    identity: sam
    owner: admin@example.com

  - name: telegram
    transport:
      kind: streamable-http
      url: http://127.0.0.1:2786/mcp
    auth:
      kind: header
      header: Authorization
      ref: TELEGRAM_MCP_TOKEN
      scheme: Bearer
    hosted:
      kind: telegram
      account: admin
      apiIdFile: telegram-api-id.secret
      apiHashFile: telegram-api-hash.secret
    chatMenu: false
    timeout: 60000
    identity: sam
    owner: admin@example.com
`;

const markFile = (id) => readFileSync(new URL(`./connector-catalog/logos/${id}.svg`, import.meta.url));

test("a connector wears the official mark of its service, recognised by its address or its hosted kind: none of them asks anybody, and a lookalike address or a custom site is not the service", async (t) => {
  const { call, web } = await start(t, { asIs: true, servers: SERVICES, memberConnectors: ["meetings"], routes: { "GET staffhub.acme.example.com/favicon.ico": { type: "image/png", body: FAVICON } } });
  for (const [name, mark] of [
    ["linear-studio", "linear"],
    ["slack-acme", "slack"],
    ["jira-acme", "jira"],
    ["wispr-flow", "wisprflow"],
    ["chargebee-acme", "chargebee"],
    ["stripe-acme", "stripe"],
    ["openwa", "whatsapp"],
    ["telegram", "telegram"],
  ]) {
    const res = await call(`/v1/logos/connector/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get("content-type"), "image/svg+xml", name);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", name);
    assert.deepEqual(res.bytes, markFile(mark), `${name} wears ${mark}`);
  }
  assert.deepEqual(web.seen, [], "a recognised service costs no request");

  const site = await call("/v1/logos/connector/staffhub-acme");
  assert.deepEqual([site.status, site.headers.get("content-type")], [200, "image/png"], "a client's own site keeps its favicon");
  assert.deepEqual(hosts(web), ["staffhub.acme.example.com"]);
  assert.equal((await call("/v1/logos/connector/slack-lookalike")).status, 404, "an address that only carries a service's name is not that service: nothing found, a letter");
  for (const name of ["slack-acme", "openwa", "telegram"]) assert.equal((await call(`/v1/logos/connector/${name}`, { identity: "nobody" })).status, 404, `${name}: only for a person who may see it`);
});
