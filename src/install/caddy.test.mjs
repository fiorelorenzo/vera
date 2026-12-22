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
