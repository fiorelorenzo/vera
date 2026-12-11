import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCaddyfile } from "./caddy.mjs";

const tenant = (over = {}) => ({ domain: "assistant.example.test", servers: [], deploy: { profile: "compose", ingress: { kind: "acme" } }, ...over });

test("acme: the site is the tenant's domain, certificates are automatic, the contact is the one given", () => {
  const text = renderCaddyfile(tenant({ deploy: { profile: "compose", ingress: { kind: "acme", email: "ops@example.test" } } }));
  assert.match(text, /^assistant\.example\.test \{$/m);
  assert.match(text, /^\temail ops@example\.test$/m);
  assert.doesNotMatch(text, /tls internal/);
});

test("internal: the proxy signs its own certificate, and says nothing about an ACME account", () => {
  const text = renderCaddyfile(tenant({ deploy: { profile: "compose", ingress: { kind: "internal" } } }));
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

test("kinds that run no proxy are refused; no address is ever bound by name", () => {
  for (const kind of ["tunnel", "none"]) assert.throws(() => renderCaddyfile(tenant({ deploy: { profile: "compose", ingress: { kind } } })), /runs no proxy/);
  assert.doesNotMatch(renderCaddyfile(tenant()), /0\.0\.0\.0/);
});
