import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDIRECT_URI, TOKEN_URL, createLinearApp } from "./linear-app.mjs";

/** Linear's token endpoint and API, where each renewal replaces both tokens and only the newest access token works. */
function linear() {
  const server = { grants: [], generation: 0, revoked: false, down: false };
  server.fetch = async (url, init) => {
    if (url === TOKEN_URL) {
      const form = Object.fromEntries(init.body);
      server.grants.push(form);
      if (server.down) return new Response("", { status: 502 });
      if (form.grant_type === "refresh_token" && form.refresh_token !== `refresh-${server.generation}`) return Response.json({ error: "invalid_grant" }, { status: 400 });
      server.generation += 1;
      server.revoked = false;
      return Response.json({ access_token: `access-${server.generation}`, refresh_token: `refresh-${server.generation}`, expires_in: 86_400 });
    }
    if (server.revoked || init.headers.authorization !== `Bearer access-${server.generation}`) return Response.json({ errors: [{ message: "revoked" }] }, { status: 401 });
    return Response.json({ data: { viewer: { name: "Vera" }, organization: { urlKey: "acme" } } });
  };
  return server;
}

function app(t, server, clock = { at: 0 }, secret = () => "client-secret") {
  const dir = mkdtempSync(join(tmpdir(), "linear-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => createLinearApp({ id: "lin", stateDir: dir, clientId: () => "client-id", clientSecret: secret, fetch: server.fetch, now: () => clock.at });
  return { dir, open, app: open() };
}

test("connecting takes the address the browser was sent back to, and keeps no token readable on disk", async (t) => {
  const server = linear();
  const { dir, app: linearApp, open } = app(t, server);
  await assert.rejects(linearApp.tracker.check(), { kind: "auth", message: /not connected/ });
  const page = new URL(linearApp.authorizeUrl());
  assert.deepEqual([page.searchParams.get("actor"), page.searchParams.get("scope"), page.searchParams.get("redirect_uri")], ["app", "read,write,app:assignable,app:mentionable", REDIRECT_URI]);
  await assert.rejects(linearApp.connect(`${REDIRECT_URI}?code=abc&state=another`), /does not answer/);
  assert.deepEqual(await linearApp.connect(`${REDIRECT_URI}?code=abc&state=${page.searchParams.get("state")}`), { app: "Vera", workspace: "acme" });
  assert.equal(server.grants[0].code, "abc");
  assert.doesNotMatch(readFileSync(join(dir, "linear-lin.token"), "utf8"), /access-1|refresh-1/);
  // A restart reads the same tokens.
  assert.equal(await open().accessToken(), "access-1");
});

test("tokens are renewed once however many calls ask, before they end and when Linear refuses one", async (t) => {
  const server = linear();
  const clock = { at: 0 };
  const { app: linearApp } = app(t, server, clock);
  await linearApp.connect("abc");
  clock.at = 86_400_000 - 1000;
  const tokens = await Promise.all([linearApp.accessToken(), linearApp.accessToken(), linearApp.accessToken()]);
  assert.deepEqual([tokens, server.grants.length], [["access-2", "access-2", "access-2"], 2]);

  server.revoked = true;
  await linearApp.tracker.check();
  assert.equal(server.generation, 3);
});

test("a Linear that does not answer keeps a token with time left, and a refused refresh asks to connect again", async (t) => {
  const server = linear();
  const clock = { at: 0 };
  const { app: linearApp } = app(t, server, clock);
  await linearApp.connect("abc");
  clock.at = 86_400_000 - 1000;
  server.down = true;
  assert.equal(await linearApp.accessToken(), "access-1");
  clock.at = 86_400_000 + 1000;
  await assert.rejects(linearApp.accessToken(), { kind: "transient" });
  server.down = false;
  server.generation += 1;
  await assert.rejects(linearApp.accessToken(), { kind: "auth" });
});
