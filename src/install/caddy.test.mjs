import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCaddyfile } from "./caddy.mjs";
import { renderTunnelConfig } from "./tunnel.mjs";
import { routesDigest } from "./render-compose.mjs";

const tenant = (over = {}) => ({ domain: "vera.example.test", servers: [], deploy: { ingress: { kind: "acme" } }, ...over });

test("acme: the site is the tenant's domain, certificates are automatic, the contact is the one given", () => {
  const text = renderCaddyfile(tenant({ deploy: { ingress: { kind: "acme", email: "ops@example.test" } } }));
  assert.match(text, /^vera\.example\.test \{$/m);
  assert.match(text, /^\temail ops@example\.test$/m);
  assert.doesNotMatch(text, /tls internal/);
});

test("internal: the proxy signs its own certificate, and says nothing about an ACME account", () => {
  const text = renderCaddyfile(tenant({ deploy: { ingress: { kind: "internal" } } }));
  assert.match(text, /^\ttls internal$/m);
  assert.doesNotMatch(text, /\temail /);
});

test("everything goes to the head on loopback, streamed and for as long as an answer takes, with the nginx vhost's headers and upload ceiling", () => {
  const text = renderCaddyfile(tenant());
  assert.match(text, /reverse_proxy 127\.0\.0\.1:3080 \{/);
  assert.match(text, /flush_interval -1/);
  assert.match(text, /read_timeout 1h/);
  assert.match(text, /Strict-Transport-Security/);
  assert.match(text, /X-Content-Type-Options "nosniff"/);
  assert.match(text, /max_size 20MB/);
  assert.match(text, /^\tadmin off$/m, "no second listener that can reload the config");
});

test("an oauth-user server brings the authorization server's fixed paths, proxied before the head", () => {
  const withGws = renderCaddyfile(tenant({ servers: [{ auth: { kind: "oauth-user" } }] }));
  assert.match(withGws, /@gws path \/\.well-known\/oauth-authorization-server .*\/attachments\/\*/);
  assert.match(withGws, /reverse_proxy 127\.0\.0\.1:8780/);
  assert.ok(withGws.indexOf("@gws") < withGws.indexOf("127.0.0.1:3080"));
  assert.doesNotMatch(renderCaddyfile(tenant()), /8780/);
});

test("Vera Code's webhook is the one path that reaches its service, as a small POST, through the proxy and through the tunnel", () => {
  const code = { features: { code: true }, code: { port: 8329, installations: [{ id: "lin" }] } };
  const proxy = renderCaddyfile(tenant(code));
  assert.match(proxy, /handle \/hooks\/linear \{\n\t\t@other not method POST\n\t\trespond @other 405\n\t\trequest_body \{\n\t\t\tmax_size 1MB\n\t\t\}\n\t\trewrite \* \/hooks\/linear\n\t\treverse_proxy 127\.0\.0\.1:8329\n\t\}/);
  assert.equal(proxy.match(/8329/g).length, 1);
  const tunnel = renderTunnelConfig(tenant({ ...code, deploy: { ingress: { kind: "tunnel", tunnelId: "t" } } }));
  assert.match(tunnel, /hostname: vera\.example\.test\n    path: \^\/hooks\/linear\$\n    service: http:\/\/127\.0\.0\.1:8329\n  - hostname: vera\.example\.test\n    service: http:\/\/127\.0\.0\.1:3080/);
  // With no tracker installed, or the module off, neither mentions the service.
  for (const off of [{ ...code, features: { code: false } }, { features: { code: true }, code: { port: 8329, installations: [] } }]) {
    assert.doesNotMatch(renderCaddyfile(tenant(off)), /8329/);
    assert.doesNotMatch(renderTunnelConfig(tenant({ ...off, deploy: { ingress: { kind: "tunnel", tunnelId: "t" } } })), /8329/);
  }
});

test("the public door's container is started again when its routes change, and a tunnel whose routes are Cloudflare's carries no digest", () => {
  const code = { features: { code: true }, code: { port: 8329, installations: [{ id: "lin" }] } };
  for (const ingress of [{ kind: "acme" }, { kind: "tunnel", tunnelId: "t", tunnelCredentialsRef: "TUNNEL" }]) {
    const off = routesDigest(tenant({ deploy: { ingress } }));
    const on = routesDigest(tenant({ ...code, deploy: { ingress } }));
    assert.equal(off.variable, on.variable);
    assert.notEqual(off.digest, on.digest);
  }
  assert.equal(routesDigest(tenant({ deploy: { ingress: { kind: "tunnel", tunnelTokenRef: "TOKEN" } } })), null);
});

test("plain HTTP redirects the installation's own names and closes the connection for anything else, with and without Apps' name", () => {
  for (const kind of ["acme", "internal"]) {
    const text = renderCaddyfile(tenant({ deploy: { ingress: { kind } } }));
    assert.match(text, /\nhttp:\/\/vera\.example\.test, http:\/\/apps\.vera\.example\.test \{\n\tredir https:\/\/\{host\}\{uri\} 308\n\}\n\nhttp:\/\/ \{\n\tabort\n\}\n/);
  }
  assert.match(renderCaddyfile(tenant({ domain: "10.0.1.5", deploy: { ingress: { kind: "internal" } } })), /\nhttp:\/\/10\.0\.1\.5 \{\n\tredir/);
  assert.doesNotMatch(renderCaddyfile(tenant({ deploy: { ingress: { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"] } } })), /redir|abort/);
});

test("acme binds every listener to the addresses named, and to all of them when none is", () => {
  const acme = (over) => renderCaddyfile(tenant({ deploy: { ingress: { kind: "acme", ...over } } }));
  assert.doesNotMatch(acme({}), /default_bind|\tbind |acme_ca/);
  assert.match(acme({ address: "203.0.113.5" }), /^\tdefault_bind 203\.0\.113\.5$/m);
  assert.match(acme({ address: ["203.0.113.5", "2001:db8::5"] }), /^\tdefault_bind 203\.0\.113\.5 2001:db8::5$/m);
  assert.match(acme({ acmeCa: "https://acme-staging-v02.api.letsencrypt.org/directory" }), /^\tacme_ca https:\/\/acme-staging-v02\.api\.letsencrypt\.org\/directory$/m);
});

test("kinds that run no proxy are refused; no address is ever bound by name", () => {
  for (const kind of ["tunnel", "none"]) assert.throws(() => renderCaddyfile(tenant({ deploy: { ingress: { kind } } })), /runs no proxy/);
  assert.doesNotMatch(renderCaddyfile(tenant()), /0\.0\.0\.0/);
});

test("private: plain HTTP on the one address named, only the listed proxies answered and believed, the headers and the upload ceiling kept", () => {
  const ingress = { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24", "10.0.2.0/24"] };
  const text = renderCaddyfile(tenant({ deploy: { ingress }, servers: [{ auth: { kind: "oauth-user" } }] }));
  assert.match(text, /^http:\/\/:80 \{\n\tbind 10\.0\.1\.5$/m);
  assert.match(text, /^\t\ttrusted_proxies static 10\.0\.0\.0\/24 10\.0\.2\.0\/24\n\t\ttrusted_proxies_strict$/m);
  assert.match(text, /header_up X-Forwarded-For \{client_ip\}/);
  assert.match(text, /max_size 20MB/);
  assert.match(text, /Strict-Transport-Security/);
  assert.doesNotMatch(text, /tls |vera\.example\.test \{|bind 0\.0\.0\.0/);
  // The refusal stands first inside `route`, ahead of every handle.
  assert.ok(text.indexOf("respond @stranger 403") < text.indexOf("handle"));
  assert.match(text, /@stranger not remote_ip 10\.0\.0\.0\/24 10\.0\.2\.0\/24 10\.0\.1\.5$/m);
  assert.match(renderCaddyfile(tenant({ deploy: { ingress: { ...ingress, port: 8080 } } })), /^http:\/\/:8080 \{$/m);
});

/** The block of the site `address` in a rendered file. */
const siteOf = (text, address) => text.slice(text.indexOf(`${address} {\n`), text.indexOf("\n}\n", text.indexOf(`${address} {\n`)) + 3);

test("the apps name answers the sandbox page and nothing else, with no cookie in either direction and none of the head's frame headers", () => {
  for (const ingress of [{ kind: "acme" }, { kind: "internal" }]) {
    const site = siteOf(renderCaddyfile(tenant({ deploy: { ingress }, servers: [{ auth: { kind: "oauth-user" } }], features: { code: true }, code: { port: 8329, installations: [{ id: "lin" }] } })), "apps.vera.example.test");
    assert.match(site, /@page \{\n\t\tmethod GET HEAD\n\t\tpath \/api\/mcp\/sandbox\n\t\}\n\thandle @page \{\n\t\trewrite \* \/api\/mcp\/sandbox\n\t\treverse_proxy 127\.0\.0\.1:3080 \{/);
    assert.match(site, /header_up -Cookie\n\t+header_up -Authorization\n\t+header_down -Set-Cookie/);
    assert.match(site, /\thandle \{\n\t\trespond 404\n\t\}\n\}\n$/);
    assert.equal(site.match(/reverse_proxy/g).length, 1, "one way to the head, and none to anything else");
    assert.doesNotMatch(site, /X-Frame-Options|Content-Security-Policy|includeSubDomains|8780|8329/);
    assert.equal(site.includes("tls internal"), ingress.kind === "internal");
  }
  assert.match(renderCaddyfile(tenant({ deploy: { ingress: { kind: "acme", appsHost: "views.example.test" } } })), /^views\.example\.test \{$/m);
  assert.doesNotMatch(renderCaddyfile(tenant({ domain: "10.0.1.5", deploy: { ingress: { kind: "internal" } } })), /apps\./);
});

test("private: the balancer is answered for the apps name too, whether or not Apps are on, and strangers are refused there as well", () => {
  const ingress = { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"] };
  const site = siteOf(renderCaddyfile(tenant({ deploy: { ingress } })), "http://apps.vera.example.test:80");
  assert.match(site, /bind 10\.0\.1\.5\n/);
  assert.ok(site.indexOf("respond @stranger 403") > 0 && site.indexOf("respond @stranger 403") < site.indexOf("handle @page"));
  assert.match(site, /header_up X-Forwarded-For \{client_ip\}/);
  assert.match(site, /respond 404/);
});
