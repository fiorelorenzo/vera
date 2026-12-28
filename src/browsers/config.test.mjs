import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerBrowserSchema, MAX_DNS_LABEL, checkContainerBrowser, createdOf, namesFor } from "./config.mjs";
import { deriveToken, tokenDigest } from "./token.mjs";
import { parseAllowlist } from "../../deploy/browser-container/egress-proxy.mjs";

const base = { secretFile: "browser-master", voices: { alpha: { port: 19601 } } };

test("defaults are filled and unknown keys are rejected", () => {
  const cfg = ContainerBrowserSchema.parse(base);
  assert.equal(cfg.memory, "2g");
  assert.equal(cfg.pidsLimit, 512);
  assert.equal(cfg.idleMinutes, 15);
  assert.equal(ContainerBrowserSchema.parse({ ...base, idleMinutes: 5 }).idleMinutes, 5);
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, idleMinutes: 0 }));
  assert.match(cfg.image, /^vera-browser:/);
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, privileged: true }));
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, voices: { alpha: { port: 19601, host: "0.0.0.0" } } }), "a voice cannot choose its bind address");
});

test("egress entries: hostnames, wildcards and ports are accepted lowercased; addresses, bare TLD wildcards and bad ports are refused", () => {
  const parse = (egress) => ContainerBrowserSchema.parse({ ...base, voices: { alpha: { port: 19601, egress } } }).voices.alpha.egress;
  assert.deepEqual(parse(["Example.COM", "*.corp.example", "api.example.net:8443"]), ["example.com", "*.corp.example", "api.example.net:8443"]);
  assert.deepEqual(parse([]), []);
  assert.deepEqual(ContainerBrowserSchema.parse(base).voices.alpha.egress, [], "no egress key means nothing is allowed");
  for (const bad of ["*", "*.com", "localhost", "10.0.0.1", "10.0.0.1:443", "1.2.3.4", "http://example.com", "example.com:0", "example.com:70000", "exa mple.com", "example.com/path", ""]) {
    assert.throws(() => parse([bad]), undefined, bad);
  }
});

test("egress: public is an explicit opt-in for a voice and for made profiles; any other word, and a mix with a list, are refused", () => {
  const voice = (egress) => ContainerBrowserSchema.parse({ ...base, voices: { alpha: { port: 19601, egress } } }).voices.alpha.egress;
  assert.equal(voice("public"), "public");
  for (const bad of ["any", "all", "*", "Public ", "", ["public"], ["example.com", "public"]]) assert.throws(() => voice(bad), undefined, JSON.stringify(bad));
  assert.equal(ContainerBrowserSchema.parse({ ...base, created: { egress: "public" } }).created.egress, "public");
  assert.deepEqual(ContainerBrowserSchema.parse({ ...base, created: {} }).created.egress, [], "default deny stays the default");
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, created: { egress: "private" } }));
});

test("the schema and the sidecar agree on which egress entries are valid", () => {
  for (const entry of ["example.com", "*.example.com", "a.b.example.com:8443", "xn--bcher-kva.example", "*.com", "10.0.0.1", "localhost", "a_b.example", "example.com:99999"]) {
    const schemaOk = ContainerBrowserSchema.safeParse({ ...base, voices: { alpha: { port: 19601, egress: [entry] } } }).success;
    let sidecarOk = true;
    try {
      parseAllowlist([entry]);
    } catch {
      sidecarOk = false;
    }
    // The sidecar does not range-check ports (the schema does), so only the schema may be stricter.
    assert.ok(!schemaOk || sidecarOk, `${entry}: the schema accepts what the sidecar refuses`);
  }
});

test("two voices cannot share a port, and a block with no voice is refused", () => {
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, voices: { a: { port: 19601 }, b: { port: 19601 } } }), /already taken by/);
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, voices: {} }), /names no agent/);
});

test("the secret file is a name under the credential root, not a path out of it", () => {
  for (const secretFile of ["../master", "/etc/master", ""]) {
    assert.throws(() => ContainerBrowserSchema.parse({ ...base, secretFile }), undefined, secretFile);
  }
});

test("ports below 1024 and voice names that are not plain lowercase names are refused", () => {
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, voices: { alpha: { port: 80 } } }));
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, voices: { "Al pha": { port: 19601 } } }));
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, memory: "lots" }));
});

test("namesFor joins a validated prefix, tenant and profile, and refuses anything that could name another container", () => {
  assert.deepEqual(namesFor({ prefix: "p-", tenantId: "acme", profile: "alpha" }), {
    container: "p-acme--alpha",
    proxy: "p-acme--alpha--egress",
    network: "p-acme--alpha--net",
    profileVolume: "p-acme--alpha--profile",
    workspaceVolume: "p-acme--alpha--workspace",
  });
  for (const bad of ["a.b", "a/b", "A", "-a", "", "a b", "a--b"]) {
    assert.throws(() => namesFor({ prefix: "p-", tenantId: "acme", profile: bad }), /plain lowercase name/, bad);
  }
});

test("names never collide across tenants or voices, whatever hyphens they contain", () => {
  const n = (tenantId, profile) => namesFor({ prefix: "p-", tenantId, profile }).container;
  assert.notEqual(n("a-b", "c"), n("a", "b-c"));
  const all = new Set();
  for (const [tenantId, profile] of [["a-b", "c"], ["a", "b-c"], ["a", "b"], ["a", "b-egress"], ["a", "b_egress"]]) {
    const names = namesFor({ prefix: "p-", tenantId, profile });
    for (const v of [names.container, names.proxy, names.network, names.profileVolume, names.workspaceVolume]) {
      // containers share one namespace, volumes another, networks a third; only containers can clash with each other here.
      if (v === names.container || v === names.proxy) assert.ok(!all.has(v), v), all.add(v);
    }
  }
  assert.throws(() => namesFor({ prefix: "p-", tenantId: "a", profile: "b--egress" }), /plain lowercase name/);
});

test("a derived token is stable, per tenant and profile, and changes with the master", () => {
  const master = "k".repeat(32);
  const t = deriveToken(master, { tenantId: "acme", profile: "alpha" });
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.equal(t, deriveToken(master, { tenantId: "acme", profile: "alpha" }));
  assert.notEqual(t, deriveToken(master, { tenantId: "acme", profile: "beta" }));
  assert.notEqual(t, deriveToken(master, { tenantId: "other", profile: "alpha" }));
  assert.notEqual(t, deriveToken("j".repeat(32), { tenantId: "acme", profile: "alpha" }));
  // The separator keeps ("a", "b-c") and ("a-b", "c") from colliding.
  assert.notEqual(deriveToken(master, { tenantId: "a", profile: "b-c" }), deriveToken(master, { tenantId: "a-b", profile: "c" }));
});

test("a short master is refused", () => {
  assert.throws(() => deriveToken("short", { tenantId: "a", profile: "b" }), /at least 24/);
});

test("a token digest is a short handle that differs per token", () => {
  const a = deriveToken("k".repeat(32), { tenantId: "a", profile: "b" });
  const b = deriveToken("k".repeat(32), { tenantId: "a", profile: "c" });
  assert.equal(tokenDigest(a).length, 16);
  assert.notEqual(tokenDigest(a), tokenDigest(b));
});

test("image is an image reference: a value docker would read as an option is refused", () => {
  for (const image of ["--privileged", "-v/:/host", "-", "my image", "img\t:1", ""]) {
    assert.throws(() => ContainerBrowserSchema.parse({ ...base, image }), undefined, JSON.stringify(image));
  }
  for (const image of ["vera-browser:154-mcp1", "registry.example.com:5000/team/browser@sha256:" + "a".repeat(64), "Img_1"]) {
    assert.equal(ContainerBrowserSchema.parse({ ...base, image }).image, image);
  }
});

/** Runs checkContainerBrowser the way tenant.mjs does and returns the issue messages. */
function issues(tenant) {
  const out = [];
  checkContainerBrowser({ voices: [{ id: "alpha" }], ...tenant }, { addIssue: (i) => out.push(i.message) });
  return out;
}
const block = (over = {}) => ContainerBrowserSchema.parse({ ...base, ...over });

test("load-time check: a tenant id the docker names cannot be built from is refused naming the id", () => {
  for (const id of ["Acme", "a.b", "a:b", "a--b", "-a", "a b"]) {
    const [msg] = issues({ id, features: { browser: true }, containerBrowser: block() });
    assert.match(msg, new RegExp(`"${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" must match`), id);
  }
  assert.deepEqual(issues({ id: "acme", features: { browser: true }, containerBrowser: block() }), []);
});

test("load-time check: a sidecar name over the 63-character DNS label limit is refused, 63 exactly is accepted", () => {
  const prefix = "vera-browser-";
  // name = prefix + tenant + "--" + voice + "--egress"
  const room = MAX_DNS_LABEL - prefix.length - "----egress".length; // tenant + voice together
  const tenant = "t".repeat(Math.floor(room / 2));
  const voice = "v".repeat(room - tenant.length);
  assert.equal(namesFor({ prefix, tenantId: tenant, profile: voice }).proxy.length, MAX_DNS_LABEL);
  assert.deepEqual(issues({ id: tenant, voices: [{ id: voice }], features: { browser: true }, containerBrowser: block({ prefix, voices: { [voice]: { port: 19601 } } }) }), []);
  const [msg] = issues({ id: tenant, voices: [{ id: voice + "x" }], features: { browser: true }, containerBrowser: block({ prefix, voices: { [voice + "x"]: { port: 19601 } } }) });
  assert.match(msg, /64 characters; it is a docker DNS name and must fit in 63/);
});

/** A stdio browser mount the way a tenant writes one: the shim, then the browser server's `--browserUrl`. */
const mount = (name, port, identity) => ({
  name,
  ...(identity ? { identity } : {}),
  transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", `http://127.0.0.1:${port}`] },
});

test("load-time check: a browser may be named after the profile a mount drives rather than a voice, and a name that is neither is refused", () => {
  const voices = [{ id: "chat" }, { id: "vortex" }];
  const containerBrowser = block({ voices: { personal: { port: 19601 }, vortex: { port: 19602 } } });
  const servers = [mount("browser", 19601, "personal"), mount("browser-vortex", 19602)];
  assert.deepEqual(issues({ id: "acme", features: { browser: true }, voices, servers, containerBrowser }), [], "`personal` is the identity of the `browser` mount, `vortex` a voice");
  const [msg] = issues({ id: "acme", features: { browser: true }, voices, servers: [mount("browser", 19601, "chat"), mount("browser-vortex", 19602)], containerBrowser });
  assert.match(msg, /names "personal", which is neither an agent nor the profile a browser mount drives/);
});

test("load-time check: a browser mount pointed at another profile's browser is refused naming the mount, the port and both profiles", () => {
  const voices = [{ id: "chat" }, { id: "vortex" }];
  const containerBrowser = block({ voices: { chat: { port: 19601 }, vortex: { port: 19602 } } });
  const msgs = issues({ id: "acme", features: { browser: true }, voices, servers: [mount("browser", 19601, "personal"), mount("browser-vortexlabs", 19602, "vortexlabs")], containerBrowser });
  assert.deepEqual(msgs, [
    'browser mount "browser" drives the profile "personal", but port 19601 is the "chat" browser of containerBrowser: set the mount\'s identity to "chat", or name that browser "personal"',
    'browser mount "browser-vortexlabs" drives the profile "vortexlabs", but port 19602 is the "vortex" browser of containerBrowser: set the mount\'s identity to "vortex", or name that browser "vortexlabs"',
  ]);
  assert.deepEqual(issues({ id: "acme", features: { browser: true }, voices, servers: [mount("browser", 19601, "chat"), mount("browser-vortexlabs", 19602, "vortex")], containerBrowser }), []);
  assert.deepEqual(issues({ id: "acme", features: { browser: true }, voices, servers: [mount("browser-elsewhere", 19700)], containerBrowser }), [], "a mount on a port no browser of the block has (a profile made in Settings) is not this check's");
});

test("load-time check: a tenant with no browser is checked for nothing, and the block is required exactly when features.browser is on", () => {
  assert.deepEqual(issues({ id: "Not A Valid Id", features: { browser: false } }), []);
  assert.match(issues({ id: "acme", features: { browser: true } })[0], /features.browser requires a `containerBrowser` block/);
  assert.match(issues({ id: "acme", features: { browser: false }, containerBrowser: block() })[0], /containerBrowser. block is set but features.browser is off/);
});

test("profiles made in Settings: absent, they reach nothing and take 9600 to 9699; set, the egress list is held to the voices' grammar and the range must be one a voice does not sit in", () => {
  assert.deepEqual(createdOf(ContainerBrowserSchema.parse(base)), { egress: [], portFrom: 9600, portTo: 9699 });
  assert.deepEqual(createdOf(ContainerBrowserSchema.parse({ ...base, created: { portFrom: 19700 } })), { egress: [], portFrom: 19700, portTo: 19799 }, "a start alone is a range of a hundred");
  assert.deepEqual(createdOf(ContainerBrowserSchema.parse({ ...base, created: { portTo: 19800 } })), { egress: [], portFrom: 19701, portTo: 19800 });
  assert.deepEqual(createdOf(ContainerBrowserSchema.parse({ ...base, created: { egress: ["App.Example.com"], portFrom: 19700, portTo: 19710 } })), { egress: ["app.example.com"], portFrom: 19700, portTo: 19710 });
  for (const bad of [{ egress: ["10.0.0.1"] }, { egress: ["*.com"] }, { portFrom: 80 }, { portFrom: 9700, portTo: 9600 }, { surprise: true }, { portFrom: 19601, portTo: 19601 }, { portTo: 19650 }]) {
    assert.equal(ContainerBrowserSchema.safeParse({ ...base, created: bad }).success, false, JSON.stringify(bad));
  }
});

test("headed lists profile names, once each, and is empty by default", () => {
  assert.deepEqual(ContainerBrowserSchema.parse(base).headed, []);
  assert.deepEqual(ContainerBrowserSchema.parse({ ...base, headed: ["alpha", "made-one"] }).headed, ["alpha", "made-one"]);
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, headed: ["alpha", "alpha"] }), /listed twice/);
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, headed: ["Not A Name"] }));
  assert.throws(() => ContainerBrowserSchema.parse({ ...base, headed: "alpha" }));
});
