// LOR-601: the live service's HTTP surface: who may ask, the stream, the picture, and what it starts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { createAuthorizer } from "../../secrets/identity-service.mjs";
import { openCdp } from "./cdp-session.mjs";
import { FAKE_JPEG, startFakeChrome } from "./fake-cdp.fixture.mjs";
import { createLiveReader } from "./live-reader.mjs";
import { createLiveServer, profilesOf } from "./live-server.mjs";
import { isBrowserMount } from "../../../guard/gated-tools.mjs";

const KEY = "k".repeat(40);
const IDKEY = "i".repeat(40);
const cleanups = [];
const keyDir = mkdtempSync(join(tmpdir(), "live-server-"));
writeFileSync(join(keyDir, "identity.key"), IDKEY, { mode: 0o600 });
process.env.ASSISTANT_IDENTITY_KEY_FILE = join(keyDir, "identity.key");
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  rmSync(keyDir, { recursive: true, force: true });
});

const tenant = { id: "t", access: { owner: "owner@example.com", member: { grants: [] } }, roles: [], servers: [{ name: "browser", owner: "owner@example.com" }] };
/** What the head sends: the shared key and the signed identity of the installation's owner (it expires within a minute). */
const head = () => ({ "x-browser-gate-key": KEY, [IDENTITY_HEADER]: signIdentity({ uid: "o".repeat(24), email: "owner@example.com", aud: "browser-live" }, IDKEY) });

async function service({ key = KEY } = {}) {
  const chrome = await startFakeChrome({ tabs: [{ id: "A".repeat(32), title: "Billing", url: "https://console.example.com/billing?x=1", visible: true }] });
  cleanups.push(() => chrome.close());
  const reader = createLiveReader({
    profiles: [{ name: "browser", label: { it: "Personale", en: "Personal" }, port: chrome.port }],
    fetchJson: async (u) => (await fetch(u)).json(),
    openCdp,
    handoffClear: async () => ({ clear: true, handoff: false }),
    pollMs: 30,
    captureMs: 0,
    captureTimeoutMs: 300,
  });
  const opts = (p) => ({ reader, readKey: () => key, port: p, tenant, authorize: createAuthorizer({ tenant, tenantId: "t", aud: "browser-live" }), mounts: ["browser"] });
  // Port 0: the server answers to the port it is given, read once it listens, never one probed and released first (LOR-966).
  const server = createLiveServer(opts(0));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  return { port, reader, chrome };
}

const get = (port, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

/** Opens the stream and resolves once `until(text)` is true of what arrived; then closes it. */
const stream = (port, query, until, headers = head()) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: `/live/stream${query}`, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => {
        text += c;
        if (until(text)) {
          req.destroy();
          resolve({ status: res.statusCode, headers: res.headers, text });
        }
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? undefined : reject(e)));
    req.setTimeout(4000, () => req.destroy(new Error("stream timed out")));
    req.end();
  });

const activities = (text) => [...text.matchAll(/event: activity\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1]));
const states = (text) => [...text.matchAll(/event: state\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1]));

test("without the key, or from a page, nothing is served", async () => {
  const { port } = await service();
  assert.equal((await get(port, "/live/stream")).status, 403);
  assert.equal((await get(port, "/live/stream", { "x-browser-gate-key": "x".repeat(40) })).status, 403);
  assert.equal((await get(port, "/live/stream", { ...head(), origin: "https://evil.example" })).status, 403);
  assert.equal((await get(port, "/live/stream", { ...head(), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await get(port, "/live/stream", { ...head(), host: "evil.example:80" })).status, 403);
  assert.equal((await get(port, `/live/picture/browser/${"A".repeat(32)}`)).status, 403);
});

test("a service with no key answers nobody", async () => {
  const { port } = await service({ key: null });
  assert.equal((await get(port, "/live/stream", head())).status, 503);
});

test("the stream sends the state of every profile, with no address query in it", async () => {
  const { port } = await service();
  const out = await stream(port, "?pictures=0", (t) => states(t).length >= 1);
  assert.equal(out.status, 200);
  assert.match(out.headers["content-type"], /text\/event-stream/);
  const [first] = states(out.text);
  assert.equal(first.profiles[0].running, true);
  assert.equal(first.profiles[0].tabs[0].url, "https://console.example.com/billing");
  assert.equal(first.profiles[0].tabs[0].picture, null, "a closed panel gets no picture");
});

test("the activity feed carries who runs and when the tabs moved, a worker's navigation reaches it, and the service takes no picture and reads no history meanwhile (LOR-983)", async () => {
  const { port, chrome } = await service();
  let moved = false;
  const out = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/live/activity", headers: { host: `127.0.0.1:${port}`, ...head() } }, (res) => {
      let text = "";
      res.on("data", (c) => {
        text += c;
        const seen = activities(text);
        if (seen.length > 0 && !moved) {
          moved = true;
          chrome.tabs[0].url = "https://console.example.com/invoices"; // a worker navigates the profile
        }
        if (seen.some((a) => a.profiles[0].changedAt > 0)) {
          req.destroy();
          resolve({ status: res.statusCode, headers: res.headers, text });
        }
      });
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? undefined : reject(e)));
    req.setTimeout(4000, () => req.destroy(new Error("feed timed out")));
    req.end();
  });
  assert.equal(out.status, 200);
  assert.match(out.headers["content-type"], /text\/event-stream/);
  const last = activities(out.text).at(-1);
  assert.deepEqual(Object.keys(last.profiles[0]).sort(), ["changedAt", "handoff", "handoffBy", "label", "name", "running"]);
  assert.equal(last.profiles[0].running, true);
  assert.equal(out.text.includes("console.example.com") || out.text.includes("Billing"), false, "no address or title");
  assert.equal(chrome.methods().includes("Page.captureScreenshot"), false, "no picture was taken");
  assert.equal(chrome.methods().includes("Page.getNavigationHistory"), false, "no history was read");
});

test("the activity feed is behind the same key and identity as the stream", async () => {
  const { port } = await service();
  assert.equal((await get(port, "/live/activity")).status, 403);
  assert.equal((await get(port, "/live/activity", { ...head(), origin: "https://evil.example" })).status, 403);
});

test("a panel that asks for pictures gets one, served as a JPEG at its own address", async () => {
  const { port, chrome } = await service();
  let got;
  let asked = false;
  const out = await stream(port, "?pictures=1", (t) => {
    if (!asked && states(t).some((s) => s.profiles[0].tabs[0]?.picture)) {
      asked = true;
      get(port, `/live/picture/browser/${chrome.tabs[0].id}`, head()).then((r) => (got = r));
    }
    return got !== undefined;
  });
  const picture = states(out.text).at(-1).profiles[0].tabs[0].picture;
  assert.ok(picture.at > 0);
  assert.equal(got.status, 200);
  assert.equal(got.headers["content-type"], "image/jpeg");
  assert.ok(got.body.equals(FAKE_JPEG));
});

test("the picture route refuses odd names and answers 404 for a tab with none", async () => {
  const { port } = await service();
  const h = head();
  assert.equal((await get(port, "/live/picture/BROWSER/abc", h)).status, 400);
  assert.equal((await get(port, `/live/picture/browser/${"B".repeat(32)}`, h)).status, 404);
  assert.equal((await get(port, "/live/stream?pictures=2", h)).status, 400);
  assert.equal((await get(port, "/live/other", h)).status, 404);
});

test("nothing is read while nobody is connected", async () => {
  const { chrome } = await service();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(chrome.commands.length, 0);
});

test("the profiles come from the tenant's browser mounts: port from --browserUrl, short label from the title", () => {
  const tenant = {
    servers: [
      { name: "browser", title: { it: "Chrome personale", en: "Personal Chrome" }, transport: { kind: "stdio", args: ["x", "--browserUrl", "http://127.0.0.1:9391"] } },
      { name: "browser-acme", title: { it: "Chrome Acme", en: "Acme Chrome" }, transport: { kind: "stdio", args: ["--browserUrl", "http://127.0.0.1:9392"] } },
      { name: "browser-nourl", transport: { kind: "stdio", args: [] } },
      { name: "dispatch", transport: { kind: "streamable-http", url: "http://127.0.0.1:8319/mcp" } },
    ],
  };
  assert.deepEqual(profilesOf(tenant, isBrowserMount), [
    { name: "browser", port: 9391, pictures: true, label: { it: "Personale", en: "Personal" } },
    { name: "browser-acme", port: 9392, pictures: true, label: { it: "Acme", en: "Acme" } },
  ]);
});
