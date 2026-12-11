// LOR-638: the live panel: whose profiles a stream shows, who may fetch a picture, and which
// debugging port is ever opened. Two users: A owns `browser-a`, B owns `browser-b`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openCdp } from "./cdp-session.mjs";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";
import { createLiveReader } from "./live-reader.mjs";
import { createLiveServer } from "./live-server.mjs";
import { createAuthorizer } from "@assistant/core/identity-service.mjs";
import { IDENTITY_HEADER, signIdentity } from "@assistant/core/identity.mjs";

const KEY = "k".repeat(40);
const IDKEY = "i".repeat(40);
const cleanups = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

const tenant = {
  id: "t",
  access: { owner: "owner@example.com", member: { grants: [] } },
  roles: [{ name: "users", members: ["a@example.com", "b@example.com"], grants: ["browser.use"], connectors: ["browser-a", "browser-b"] }],
  servers: [
    { name: "browser-a", owner: "a@example.com" },
    { name: "browser-b", owner: "b@example.com" },
  ],
};
const A = { uid: "a".repeat(24), email: "a@example.com", aud: "browser-live" };
const B = { uid: "b".repeat(24), email: "b@example.com", aud: "browser-live" };
const M = { uid: "c".repeat(24), email: "m@example.com", aud: "browser-live" };
const idh = (who) => ({ [IDENTITY_HEADER]: signIdentity(who, IDKEY), "x-browser-gate-key": KEY });

async function service() {
  const tabsA = [{ id: "A".repeat(32), title: "A page", url: "https://a.example.com/x", visible: true }];
  const tabsB = [{ id: "B".repeat(32), title: "B page", url: "https://b.example.com/x", visible: true }];
  const ca = await startFakeChrome({ tabs: tabsA });
  const cb = await startFakeChrome({ tabs: tabsB });
  cleanups.push(() => ca.close(), () => cb.close());
  const touched = [];
  const reader = createLiveReader({
    profiles: [
      { name: "browser-a", label: { it: "A", en: "A" }, port: ca.port },
      { name: "browser-b", label: { it: "B", en: "B" }, port: cb.port },
    ],
    fetchJson: async (u) => {
      touched.push(new URL(u).port);
      return (await fetch(u)).json();
    },
    openCdp,
    handoffClear: async () => ({ clear: true, handoff: false }),
    pollMs: 30,
    captureMs: 0,
    captureTimeoutMs: 300,
  });
  const opts = (port) => ({ reader, readKey: () => KEY, port, tenant, authorize: createAuthorizer({ tenant, tenantId: "t", aud: "browser-live" }), mounts: ["browser-a", "browser-b"] });
  // Port 0: the server answers to the port it is given, read once it listens, never one probed and released first (LOR-966).
  const server = createLiveServer(opts(0));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  return { port, reader, ca, cb, touched, portA: String(ca.port), portB: String(cb.port) };
}

const get = (port, path, headers) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

const firstState = (port, headers) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/live/stream?pictures=1", headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => {
        text += c;
        const m = [...text.matchAll(/event: state\ndata: (.*)\n\n/g)].map((x) => JSON.parse(x[1]));
        if (m.some((s) => s.profiles.every((p) => p.running))) {
          req.destroy();
          resolve({ status: res.statusCode, state: m.at(-1), close: () => {} });
        }
      });
      res.on("end", () => reject(new Error(`stream ended with ${res.statusCode}`)));
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? undefined : reject(e)));
    req.setTimeout(4000, () => req.destroy(new Error("timed out")));
    req.end();
  });

const withIdentityKey = async (fn) => {
  const { writeFileSync, rmSync } = await import("node:fs");
  const file = `${process.cwd()}/.live-users-idkey`;
  writeFileSync(file, IDKEY, { mode: 0o600 });
  process.env.ASSISTANT_IDENTITY_KEY_FILE = file;
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
};

test("two users: each stream shows only the profile its caller owns, and B's port is never opened while only A is connected", async () => {
  await withIdentityKey(async () => {
    const s = await service();
    const a = await firstState(s.port, idh(A));
    assert.deepEqual(a.state.profiles.map((p) => p.name), ["browser-a"]);
    assert.ok(!s.touched.includes(s.portB), "B's debugging port was never asked");
    assert.equal(s.cb.commands.length, 0);
    const b = await firstState(s.port, idh(B));
    assert.deepEqual(b.state.profiles.map((p) => p.name), ["browser-b"]);
  });
});

test("a picture of another user's profile is 404, the owner's own is not refused", async () => {
  await withIdentityKey(async () => {
    const s = await service();
    assert.equal((await get(s.port, `/live/picture/browser-b/${"B".repeat(32)}`, idh(A))).status, 404);
    assert.equal((await get(s.port, `/live/picture/browser-a/${"B".repeat(32)}`, idh(A))).status, 404); // reachable, no picture
    assert.equal((await get(s.port, `/live/picture/browser-b/${"B".repeat(32)}`, idh(B))).status, 404);
  });
});

test("the owner of the installation does not see another person's profile either", async () => {
  await withIdentityKey(async () => {
    const s = await service();
    const o = await firstState(s.port, idh({ uid: "d".repeat(24), email: "owner@example.com", aud: "browser-live" }));
    // Both profiles are somebody else's: nothing is shown and no debugging port is asked.
    assert.deepEqual(o.state.profiles, []);
    assert.ok(!s.touched.includes(s.portA) && !s.touched.includes(s.portB));
  });
});

test("no identity is 401, a member without browser.use is 403, a wrong audience is 401", async () => {
  await withIdentityKey(async () => {
    const s = await service();
    assert.equal((await get(s.port, "/live/stream", { "x-browser-gate-key": KEY })).status, 401);
    assert.equal((await get(s.port, "/live/stream", idh(M))).status, 403);
    assert.equal((await get(s.port, "/live/stream", idh({ ...A, aud: "dispatch" }))).status, 401);
    assert.equal((await get(s.port, "/live/stream", { [IDENTITY_HEADER]: signIdentity(A, IDKEY) })).status, 403, "the key is still required");
  });
});

test("a profile Settings made for one person is on that person's stream only, through the service's own scope rule", async () => {
  await withIdentityKey(async () => {
    const cm = await startFakeChrome({ tabs: [{ id: "M".repeat(32), title: "M", url: "https://m.example.com/", visible: true }] });
    const ca = await startFakeChrome({ tabs: [{ id: "A".repeat(32), title: "A", url: "https://a.example.com/", visible: true }] });
    const cb = await startFakeChrome({ tabs: [{ id: "B".repeat(32), title: "B", url: "https://b.example.com/", visible: true }] });
    cleanups.push(() => cm.close(), () => ca.close(), () => cb.close());
    const touched = [];
    const owners = { "browser-a": "a@example.com", "made-a": "a@example.com", "made-b": "b@example.com" };
    const reader = createLiveReader({
      profiles: [
        { name: "browser-a", label: { it: "A", en: "A" }, port: cm.port },
        { name: "made-a", label: { it: "made-a", en: "made-a" }, port: ca.port },
        { name: "made-b", label: { it: "made-b", en: "made-b" }, port: cb.port },
      ],
      fetchJson: async (u) => {
        touched.push(new URL(u).port);
        return (await fetch(u)).json();
      },
      openCdp,
      handoffClear: async () => ({ clear: true, handoff: false }),
      pollMs: 30,
      captureMs: 0,
      captureTimeoutMs: 300,
    });
    const scopeOf = (_t, caller) => (name) => owners[name] === caller.email;
    const opts = (port) => ({ reader, readKey: () => KEY, port, tenant, authorize: createAuthorizer({ tenant, tenantId: "t", aud: "browser-live" }), mounts: () => Object.keys(owners), scopeOf });
    // Port 0: the server answers to the port it is given, read once it listens, never one probed and released first (LOR-966).
    const server = createLiveServer(opts(0));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    cleanups.push(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));

    const a = await firstState(port, idh(A));
    assert.deepEqual(a.state.profiles.map((p) => p.name), ["browser-a", "made-a"]);
    assert.ok(!touched.includes(String(cb.port)), "B's made profile was never opened for A");
    assert.equal((await get(port, `/live/picture/made-b/${"B".repeat(32)}`, idh(A))).status, 404);
    const b = await firstState(port, idh(B));
    assert.deepEqual(b.state.profiles.map((p) => p.name), ["made-b"]);
  });
});
