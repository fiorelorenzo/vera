import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { BootFailure } from "./ci-boot.mjs";
import { Browser, parseArgs } from "./oidc-proof.mjs";
import { assertIdpWiring, idpOverlayYaml } from "./oidc-stack.mjs";

const wired = (change = {}) => ({
  services: {
    api: { ports: [{ target: 3080, host_ip: "127.0.0.1", published: "3094" }, { target: 40123, host_ip: "127.0.0.1", published: "40123" }], environment: { NODE_EXTRA_CA_CERTS: "/oidc-tls/cert.pem" }, ...change.api },
    idp: { network_mode: "service:api", ...change.idp },
  },
});

test("the provider double is a sidecar of the head, published nowhere but through the head on loopback, and the head trusts its certificate", () => {
  assertIdpWiring(wired(), { idpPort: 40123 });
  assert.throws(() => assertIdpWiring(wired({ idp: { ports: [{ target: 40123 }] } }), { idpPort: 40123 }), /idp publishes ports/);
  assert.throws(() => assertIdpWiring(wired({ idp: { network_mode: "bridge" } }), { idpPort: 40123 }), /expected service:api/);
  assert.throws(() => assertIdpWiring(wired({ api: { ports: [{ target: 40123, host_ip: "0.0.0.0" }] } }), { idpPort: 40123 }), /127\.0\.0\.1 only/);
  assert.throws(() => assertIdpWiring(wired({ api: { environment: {} } }), { idpPort: 40123 }), /NODE_EXTRA_CA_CERTS/);
  assert.throws(() => assertIdpWiring({ services: { api: wired().services.api } }, { idpPort: 40123 }), BootFailure);
});

test("the overlay publishes the provider's port on loopback once and gives the sidecar no ports of its own", () => {
  const text = idpOverlayYaml({ project: "p", image: "img:1", idpPort: 40123, tlsDir: "/run/tls", configDir: "/run/idp" });
  assert.match(text, /"127\.0\.0\.1:40123:40123"/);
  assert.equal(text.match(/^\s+ports:/gm).length, 1);
  assert.match(text, /network_mode: "service:api"/);
});

test("the browser keeps a cookie per origin, sends it back, and forgets it when the head expires it", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.cookie ?? "");
    if (req.url === "/set") res.setHeader("set-cookie", ["refreshToken=abc; Path=/; HttpOnly", "session=one; Path=/"]);
    if (req.url === "/clear") res.setHeader("set-cookie", ["refreshToken=; Max-Age=0; Path=/"]);
    res.writeHead(302, { location: "/next" });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = new Browser();
    const hop = await browser.send(`${origin}/set`);
    assert.equal(hop.status, 302);
    assert.equal(hop.location, `${origin}/next`, "a redirect is reported, never followed");
    await browser.send(`${origin}/again`);
    assert.equal(seen[1], "refreshToken=abc; session=one");
    await browser.send(`${origin}/clear`);
    await browser.send(`${origin}/after`);
    assert.equal(seen[3], "session=one");
    assert.equal(new Browser().cookie(origin, "session"), undefined, "a second browser has none of it");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the proof refuses a break it does not know and a port that is not one", () => {
  assert.equal(parseArgs(["--break", "session-secret"]).break, "session-secret");
  assert.throws(() => parseArgs(["--break", "render"]), /--break accepts/);
  assert.throws(() => parseArgs(["--api-port", "80"]), /not a port/);
});
