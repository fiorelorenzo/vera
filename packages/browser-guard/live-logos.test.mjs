// LOR-785: the logo of a site in the browser panel. Who may ask, for which sites, and that a page the panel will not describe is never looked up.
// A stand-in Chrome per profile; `logos` is a stub that records what it was asked for, so what is checked here is the question the service asks
// (which host, with which hint) and whom it answers, not the fetch itself (`packages/core/logos.test.mjs`).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "@assistant/core/identity.mjs";
import { createAuthorizer } from "@assistant/core/identity-service.mjs";
import { openCdp } from "./cdp-session.mjs";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";
import { createLiveReader } from "./live-reader.mjs";
import { createLiveServer } from "./live-server.mjs";
import { DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS } from "@assistant/core/browser-live.mjs";

const KEY = "k".repeat(40);
const IDKEY = "i".repeat(40);
const cleanups = [];
const keyDir = mkdtempSync(join(tmpdir(), "live-logos-"));
writeFileSync(join(keyDir, "identity.key"), IDKEY, { mode: 0o600 });
process.env.ASSISTANT_IDENTITY_KEY_FILE = join(keyDir, "identity.key");
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  rmSync(keyDir, { recursive: true, force: true });
});

const PALETTE = { graphite: { fg: "ink", bg: "ground", ring: "edge" } };
const tenant = {
  id: "t",
  access: { owner: "owner@example.com", member: { grants: [] } },
  brand: { palette: PALETTE },
  roles: [{ name: "users", members: ["a@example.com", "b@example.com"], grants: ["browser.use"], connectors: ["browser-a", "browser-b"] }],
  servers: [
    { name: "browser-a", owner: "a@example.com" },
    { name: "browser-b", owner: "b@example.com" },
  ],
};
const A = { uid: "a".repeat(24), email: "a@example.com", aud: "browser-live" };
const B = { uid: "b".repeat(24), email: "b@example.com", aud: "browser-live" };
const as = (who) => ({ [IDENTITY_HEADER]: signIdentity(who, IDKEY), "x-browser-gate-key": KEY });
const PNG = { type: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) };

const tab = (id, url, extra = {}) => ({ id: id.repeat(32), title: "A page", url, visible: true, ...extra });

async function service(tabsA, tabsB = [tab("B", "https://b.example.com/x")]) {
  const ca = await startFakeChrome({ tabs: tabsA });
  const cb = await startFakeChrome({ tabs: tabsB });
  cleanups.push(() => ca.close(), () => cb.close());
  const asked = [];
  const logos = { site: async (host, options = {}) => (asked.push([host, options.hint ?? null]), host === "nologo.example.com" ? null : PNG) };
  const reader = createLiveReader({
    profiles: [
      { name: "browser-a", label: { it: "A", en: "A" }, port: ca.port },
      { name: "browser-b", label: { it: "B", en: "B" }, port: cb.port },
    ],
    fetchJson: async (u) => (await fetch(u)).json(),
    openCdp,
    handoffClear: async () => ({ clear: true, handoff: false }),
    neverPicture: { hosts: DEFAULT_NEVER_PICTURE_HOSTS, words: DEFAULT_NEVER_PICTURE_WORDS },
    pollMs: 30,
    captureMs: 0,
    captureTimeoutMs: 300,
  });
  const leave = reader.subscribe({ pictures: false }, () => {});
  cleanups.push(async () => leave());
  const opts = (port) => ({ reader, logos, readKey: () => KEY, port, tenant, authorize: createAuthorizer({ tenant, tenantId: "t", aud: "browser-live" }), mounts: ["browser-a", "browser-b"] });
  // Port 0: the server answers to the port it is given, read once it listens, never one probed and released first (LOR-966).
  const server = createLiveServer(opts(0));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  for (let i = 0; i < 100 && (reader.logoSites("browser-a").size === 0 || reader.logoSites("browser-b").size === 0); i++) await new Promise((r) => setTimeout(r, 20));
  return { port, asked, reader };
}

const get = (port, path, headers) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

test("a site the profile has open gets its logo, asked for with the icon the page itself named, served inert", async () => {
  const { port, asked } = await service([tab("A", "https://app.example.com/dashboard?token=1", { faviconUrl: "https://app.example.com/static/icon.png" })]);
  const res = await get(port, "/live/logo/browser-a/app.example.com", as(A));
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "image/png");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-security-policy"], "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.deepEqual(res.body, PNG.bytes);
  assert.deepEqual(asked, [["app.example.com", "https://app.example.com/static/icon.png"]]);
});

test("a site that was in the tab's history counts, and a site that was never open is not looked up for anybody", async () => {
  const { port, asked } = await service([tab("A", "https://app.example.com/two", { history: { currentIndex: 1, entries: [{ id: 1, url: "https://docs.example.org/guide?x=1", title: "Guide" }, { id: 2, url: "https://app.example.com/two", title: "Two" }] } })]);
  assert.equal((await get(port, "/live/logo/browser-a/docs.example.org", as(A))).status, 200);
  const before = asked.length;
  for (const host of ["never.example.net", "example.com", "app.example.com.evil.test", "localhost", "127.0.0.1"]) assert.equal((await get(port, `/live/logo/browser-a/${host}`, as(A))).status, 404, host);
  assert.equal(asked.length, before, "the install was not asked to fetch an address the profile never had open");
});

test("a page on the closed list, a blank tab and a page with no logo are drawn by the page as a letter mark: nothing is fetched for the first two", async () => {
  const { port, asked } = await service([tab("A", "https://my.bitwarden.com/"), tab("C", "about:blank"), tab("D", "https://mybank.example.com/accounts"), tab("E", "https://nologo.example.com/")]);
  for (const host of ["my.bitwarden.com", "mybank.example.com"]) assert.equal((await get(port, `/live/logo/browser-a/${host}`, as(A))).status, 404, host);
  assert.equal((await get(port, "/live/logo/browser-a/nologo.example.com", as(A))).status, 404, "asked, and there is none");
  assert.deepEqual(asked.map(([host]) => host), ["nologo.example.com"]);
});

test("a person gets logos of their own profile's sites only", async () => {
  const { port, asked } = await service([tab("A", "https://a-only.example.com/")], [tab("B", "https://b-only.example.com/")]);
  assert.equal((await get(port, "/live/logo/browser-b/b-only.example.com", as(A))).status, 404, "B's profile is not A's");
  assert.equal((await get(port, "/live/logo/browser-a/b-only.example.com", as(A))).status, 404, "nor is B's site one of A's");
  assert.equal((await get(port, "/live/logo/browser-a/a-only.example.com", as(B))).status, 404);
  assert.equal((await get(port, "/live/logo/browser-b/b-only.example.com", as(B))).status, 200);
  assert.deepEqual(asked.map(([host]) => host), ["b-only.example.com"]);
});

test("without the key, from a page, or with a malformed name nothing is served", async () => {
  const { port, asked } = await service([tab("A", "https://app.example.com/")]);
  assert.equal((await get(port, "/live/logo/browser-a/app.example.com", {})).status, 403);
  assert.equal((await get(port, "/live/logo/browser-a/app.example.com", { ...as(A), origin: "https://evil.example.com" })).status, 403);
  assert.equal((await get(port, "/live/logo/Browser_A/app.example.com", as(A))).status, 400);
  assert.equal((await get(port, "/live/logo/browser-a/App.Example.com", as(A))).status, 400);
  assert.deepEqual(asked, []);
});

test("the palette for the letter mark is the tenant's own, for anyone the panel is for", async () => {
  const { port } = await service([tab("A", "https://app.example.com/")]);
  const res = await get(port, "/live/palette", as(A));
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString()), { palette: PALETTE });
  assert.equal((await get(port, "/live/palette", {})).status, 403);
});
