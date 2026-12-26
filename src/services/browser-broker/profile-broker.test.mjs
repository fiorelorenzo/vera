import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createBroker, createBrokerHandler } from "./profile-broker.mjs";

// A fake `BrowserProfiles` plus the two broker-only helpers `src/browsers/
// profiles.mjs` exports beside it: enough to prove the two behaviours the broker's own
// acceptance criteria name (started by us, stopped after the idle window) without a real
// Chrome or a real 15-minute wait. `up`/`stop` mutate `up` on the fake registry entry, so
// `list()` reflects whatever the broker itself last did, the same as the real CDP-backed
// adapter would.
function fakeHarness({ name = "scratch", cdpPort = 9393 } = {}) {
  const cdpUrl = `http://127.0.0.1:${cdpPort}`;
  const registry = new Map([[name, { up: false }]]);
  const calls = { up: 0, stop: 0 };
  return {
    calls,
    registry,
    browserProfiles: {
      async list() {
        return { profiles: [...registry.entries()].map(([n, p]) => ({ name: n, up: p.up, cdpUrl })) };
      },
      async up({ name: n }) {
        calls.up++;
        registry.get(n).up = true;
        return { name: n, cdpUrl };
      },
    },
    async stop({ name: n }) {
      calls.stop++;
      registry.get(n).up = false;
    },
    isPinned() {
      return { pinned: false };
    },
  };
}

/** A fake clock `waitForRoom`/the idle sweep read through `now`, advanced by hand so the test
 * never waits on a real timer. */
function fakeClock(startMs = 1) {
  let value = startMs;
  return { now: () => value, advance: (ms) => (value += ms) };
}

test("ensure on a cold profile calls the harness's up() and records startedByUs: true", async () => {
  const harness = fakeHarness();
  const clock = fakeClock();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    now: clock.now,
  });

  const target = await broker.resolveTarget({ profile: "scratch" });
  assert.equal(target.up, false, "fake registry did not start cold");
  const result = await broker.ensure(target);

  assert.equal(result.ok, true);
  assert.equal(result.startedByUs, true);
  assert.equal(harness.calls.up, 1, "up() was not called for a cold profile");
  assert.equal(harness.registry.get("scratch").up, true);
  assert.deepEqual(broker.snapshot().profiles, [
    { profile: "scratch", startedByUs: true, idleForMs: 0, baselinePages: 0, trackedPages: 0 },
  ]);
});

test("ensure says how long it waited for memory before it started the profile, so a slow start can be told from a slow Chrome", async () => {
  const harness = fakeHarness();
  const clock = fakeClock();
  let reads = 0;
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => {
      clock.advance(2000);
      return ++reads === 1 ? 0.1 : 4;
    },
    now: clock.now,
    pollMs: 1,
  });
  const result = await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  assert.equal(result.ok, true);
  assert.equal(result.waitedMs, 4000);
  assert.equal(harness.calls.up, 1);
});

test("a profile found up at first sight (broker restarted, backup) gets a full idle window, is stopped after it, and the next call wakes it", async () => {
  const harness = fakeHarness();
  harness.registry.get("scratch").up = true; // up before this broker process ever heard of it
  const clock = fakeClock();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    now: clock.now,
    idleMs: 15 * 60 * 1000,
  });

  await broker.sweep(); // first sight seeds the clock, stops nothing
  assert.equal(harness.calls.stop, 0);
  clock.advance(14 * 60 * 1000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "stopped before its idle window ran from first sight");
  clock.advance(2 * 60 * 1000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1);
  assert.equal(harness.registry.get("scratch").up, false);

  const woken = await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  assert.equal(woken.ok, true);
  assert.equal(harness.calls.up, 1, "the next call started the stopped profile");
  assert.equal(harness.registry.get("scratch").up, true);
  clock.advance(60 * 1000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1, "a woken profile gets its own idle window");
});

test("an ensure on a profile already up restarts nothing and the sweep still stops it once idle", async () => {
  const harness = fakeHarness();
  harness.registry.get("scratch").up = true;
  const clock = fakeClock();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    now: clock.now,
    idleMs: 1000,
  });

  const result = await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  assert.equal(harness.calls.up, 0, "up() was called for a profile that was already up");
  assert.equal(result.ok, true);
  clock.advance(10_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1);
});

test("the idle sweep stops exactly a profile the broker started, once IDLE_MS has passed with no further use", async () => {
  const harness = fakeHarness();
  const clock = fakeClock();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    now: clock.now,
    idleMs: 15 * 60 * 1000,
  });

  await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  assert.equal(harness.registry.get("scratch").up, true);

  clock.advance(14 * 60 * 1000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "the sweep fired before the idle window elapsed");
  assert.equal(harness.registry.get("scratch").up, true);

  clock.advance(2 * 60 * 1000); // now 16 minutes idle, past the 15-minute window
  await broker.sweep();
  assert.equal(harness.calls.stop, 1, "the sweep did not stop the profile once idle");
  assert.equal(harness.registry.get("scratch").up, false);
  assert.equal(broker.snapshot().profiles[0].startedByUs, false);
});

test("a pinned profile (login marker or an attached VNC client) survives the idle sweep", async () => {
  const harness = fakeHarness();
  harness.isPinned = () => ({ pinned: true, reason: "vnc-client-attached clients=1" });
  const clock = fakeClock();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    now: clock.now,
    idleMs: 1000,
  });

  await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  clock.advance(10_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "the sweep stopped a profile a human is pinned into");
  assert.equal(harness.registry.get("scratch").up, true);
});

test("resolveTarget rejects an unknown profile name before ensure ever runs", async () => {
  const harness = fakeHarness();
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned });
  await assert.rejects(() => broker.resolveTarget({ profile: "made-up" }), /no profile named "made-up"/);
});

/** The broker's HTTP surface on an ephemeral loopback port, for the length of `fn`. */
async function withServer(broker, fn) {
  const server = createServer(createBrokerHandler(broker, () => {}));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("GET /made lists the profiles made from Settings with their ports, so a service with no Docker can hand one a screen", async () => {
  const harness = fakeHarness();
  const made = [{ name: "shop", port: 19610, purpose: "orders" }];
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned, made: async () => made });
  await withServer(broker, async (base) => {
    const res = await fetch(`${base}/made`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { profiles: made });
  });
});

test("GET /made says so when the made profiles cannot be read, never an empty list that reads as none", async () => {
  const harness = fakeHarness();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: harness.isPinned,
    made: async () => {
      throw new Error("the guard refused volume ls");
    },
  });
  await withServer(broker, async (base) => {
    const res = await fetch(`${base}/made`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).reason, /could not be read: the guard refused volume ls/);
  });
});

test("POST /ensure starts a made profile by name and refuses an unknown one", async () => {
  const harness = fakeHarness({ name: "shop", cdpPort: 19610 });
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned, listPagesFn: async () => [], readAvailableMemoryGBFn: () => 4 });
  await withServer(broker, async (base) => {
    const post = (profile) => fetch(`${base}/ensure`, { method: "POST", body: JSON.stringify({ profile }) });
    const ok = await post("shop");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).cdpPort, 19610);
    assert.equal(harness.calls.up, 1);
    const unknown = await post("nobody");
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).reason, /no profile named "nobody"/);
  });
});

test("with a service key configured every call needs it: /ensure, /state and /made are refused without it, and nothing is started", async () => {
  const harness = fakeHarness();
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned, made: async () => [] });
  const KEY = `service-${"k".repeat(40)}`;
  const serve = (opts) => {
    const server = createServer(createBrokerHandler(broker, () => {}, opts));
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
  };
  const keyed = await serve({ readKey: () => KEY });
  const ensure = (headers = {}) => fetch(`${keyed.base}/ensure`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ profile: "scratch" }) });
  try {
    for (const headers of [{}, { "x-browser-gate-key": "wrong" }, { "x-browser-gate-key": `${KEY}x` }]) assert.equal((await ensure(headers)).status, 403, JSON.stringify(headers));
    assert.equal((await fetch(`${keyed.base}/state`)).status, 403);
    assert.equal((await fetch(`${keyed.base}/made`)).status, 403);
    assert.equal(harness.calls.up, 0, "no browser was started for a caller without the key");
    assert.equal((await ensure({ "x-browser-gate-key": KEY })).status, 200);
    assert.equal(harness.calls.up, 1);
  } finally {
    await keyed.close();
  }
  const keyless = await serve({ readKey: () => null });
  try {
    assert.equal((await fetch(`${keyless.base}/state`)).status, 503, "a box with no key answers nobody");
  } finally {
    await keyless.close();
  }
});

test("a call that names a person is held to the profiles that person may use: another's profile is 'no such profile' and starts nothing", async () => {
  const harness = fakeHarness();
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned });
  const KEY = `service-${"k".repeat(40)}`;
  const identity = {
    authorize: (headers) => (headers["x-vera-identity"] === "alice" ? { ok: true, caller: { name: "alice" } } : { ok: false, status: 401 }),
    mayUse: (caller) => caller.name === "bob",
  };
  const server = createServer(createBrokerHandler(broker, () => {}, { readKey: () => KEY, identity }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ensure = (who) => fetch(`http://127.0.0.1:${server.address().port}/ensure`, { method: "POST", headers: { "content-type": "application/json", "x-browser-gate-key": KEY, "x-vera-identity": who }, body: JSON.stringify({ profile: "scratch" }) });
  try {
    assert.equal((await ensure("alice")).status, 404, "a person who may not use it");
    assert.equal((await ensure("forged")).status, 401, "an identity that does not verify");
    assert.equal(harness.calls.up, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the page cap reads and closes pages with the bearer a container browser's front wants, and a refusal is an error", async () => {
  const { listPages, closePage } = await import("./profile-policy.mjs");
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization ?? "-"}`);
    if (req.headers.authorization !== "Bearer ok") return res.writeHead(401).end("{}");
    res.end(req.url === "/json/list" ? JSON.stringify([{ id: "P1", type: "page" }, { id: "W", type: "service_worker" }]) : "Target is closing");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    assert.deepEqual((await listPages(port, { headers: { authorization: "Bearer ok" } })).map((p) => p.id), ["P1"]);
    await closePage(port, "P1", { headers: { authorization: "Bearer ok" }, prefix: "/cdp-raw" });
    await assert.rejects(listPages(port), /answered 401/);
    assert.deepEqual(seen, ["/json/list Bearer ok", "/cdp-raw/json/close/P1 Bearer ok", "/json/list -"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// A hold told to the broker (an open question, a password asked for or held) pins a profile like a human does, until it is released or lapses.
async function upProfile({ idleMs = 1000, ...extra } = {}) {
  const harness = fakeHarness();
  const clock = fakeClock();
  const broker = createBroker({ browserProfiles: harness.browserProfiles, stop: harness.stop, isPinned: harness.isPinned, listPagesFn: async () => [], closePageFn: async () => {}, readAvailableMemoryGBFn: () => 4, now: clock.now, idleMs, ...extra });
  await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  return { harness, clock, broker };
}

test("a pending approval keeps an idle profile up, and answering it lets the idle clock run again", async () => {
  const { harness, clock, broker } = await upProfile();
  broker.hold({ profile: "scratch", key: "toolu_1", kind: "approval", ttlMs: 10 * 60_000 });
  clock.advance(5000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "stopped under a question waiting for the owner");
  broker.release({ profile: "scratch", key: "toolu_1" });
  clock.advance(500);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "the approved call gets a full idle window to run in");
  clock.advance(1000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1, "an answered question no longer pins");
});

test("a password asked for or held pins the profile until released", async () => {
  const { harness, clock, broker } = await upProfile();
  broker.hold({ profile: "scratch", key: "req-1", kind: "secret", ttlMs: 5 * 60_000 });
  clock.advance(60_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0);
  broker.release({ profile: "scratch", key: "req-1" });
  clock.advance(2000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1);
});

test("a hold lapses at its expiry, and a caller cannot ask for more than the broker's cap", async () => {
  const { harness, clock, broker } = await upProfile({ maxHoldMs: 60_000 });
  broker.hold({ profile: "scratch", key: "forgotten", kind: "approval", ttlMs: 6 * 60 * 60_000 });
  clock.advance(59_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0);
  clock.advance(2000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1, "a forgotten question kept the profile up past its bound");
});

test("a hold on one profile does not pin another", async () => {
  const { harness, clock, broker } = await upProfile();
  broker.hold({ profile: "other", key: "k", kind: "approval", ttlMs: 60_000 });
  clock.advance(2000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1);
});

test("a hold told again before it lapses keeps a profile up past the broker's cap, and stops being kept once nobody tells it", async () => {
  const { harness, clock, broker } = await upProfile({ maxHoldMs: 60_000 });
  const tell = () => broker.hold({ profile: "scratch", key: "toolu_1", kind: "approval", ttlMs: 6 * 60 * 60_000 });
  for (let i = 0; i < 5; i++) {
    tell();
    clock.advance(50_000);
    await broker.sweep();
  }
  assert.equal(harness.calls.stop, 0, "a question open for minutes was stopped under");
  clock.advance(61_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1, "a question nobody tells the broker about any more pins nothing");
});

test("an approval waiting longer than the idle limit leaves the browser and its page up, and the approved call lands on the same page", async () => {
  const closed = [];
  const { harness, clock, broker } = await upProfile({ idleMs: 15 * 60_000, listPagesFn: async () => [{ id: "P1" }], closePageFn: async (_port, id) => closed.push(id) });
  const tell = () => broker.hold({ profile: "scratch", key: "toolu_1", kind: "approval", ttlMs: 25 * 60_000 });
  tell();
  for (let i = 0; i < 20; i++) {
    clock.advance(60_000);
    await broker.sweep();
  }
  assert.equal(harness.calls.stop, 0, "stopped under an approval open for 20 minutes");
  assert.deepEqual(closed, [], "the page the approval is about was closed");
  broker.release({ profile: "scratch", key: "toolu_1" });
  const again = await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  assert.equal(again.ok, true);
  assert.equal(harness.calls.up, 1, "the approved call started a second browser instead of using the one it was asked in");
});

test("when the escalation service stops telling, the pin lapses at its own expiry, and never earlier than it said", async () => {
  const { harness, clock, broker } = await upProfile({ idleMs: 15 * 60_000 });
  broker.hold({ profile: "scratch", key: "toolu_1", kind: "approval", ttlMs: 20 * 60_000 });
  clock.advance(19 * 60_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "stopped while the service was silent but the question had time left");
  clock.advance(2 * 60_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 0, "the idle window restarts when the pin lapses");
  clock.advance(16 * 60_000);
  await broker.sweep();
  assert.equal(harness.calls.stop, 1);
});

// Closing a turn's tabs: what the broker hands the closer (`turn-tabs.mjs`, tried against a real Chrome beside it) and what it remembers.
function fakeBrowser(tabs) {
  const open = new Map(tabs.map((id) => [id, `https://example.test/${id}`]));
  return {
    open,
    async openBrowser() {
      return {
        async send(method, params) {
          if (method === "Target.getTargets") return { targetInfos: [...open].map(([targetId, url]) => ({ targetId, type: "page", url })) };
          if (method === "Target.attachToTarget") return { sessionId: params.targetId };
          if (method === "Runtime.evaluate") return { result: { value: params.expression.includes("contenteditable") ? { filled: false, changed: false } : { title: "Page", text: "Nothing", extras: "" } } };
          if (method === "Target.closeTarget") open.delete(params.targetId);
          return { success: true };
        },
        close() {},
      };
    },
  };
}

test("a turn end closes that conversation's tabs only, keeps the kept ones, and leaves a screen a person is on alone", async (t) => {
  const browser = fakeBrowser(["mine", "kept", "theirs", "older"]);
  let pinned = false;
  const harness = fakeHarness();
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: () => ({ pinned, reason: "handoff" }),
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    openBrowser: browser.openBrowser,
  });
  await broker.ensure(await broker.resolveTarget({ profile: "scratch" }));
  broker.noteTabs({ profile: "scratch", conversation: "a", opened: ["mine", "kept"], kept: ["kept"] });
  broker.noteTabs({ profile: "scratch", conversation: "b", opened: ["theirs", "mine"] });

  pinned = true;
  assert.deepEqual(await broker.endTurn("a"), { closed: 0, pending: true });
  pinned = false;
  assert.deepEqual(await broker.endTurn("a"), { closed: 1, pending: false }, "looked at again at the next turn end");
  assert.deepEqual([...browser.open.keys()], ["kept", "theirs", "older"]);
  assert.deepEqual(await broker.endTurn("a"), { closed: 0, pending: false });
  assert.deepEqual(await broker.endTurn("nobody"), { closed: 0, pending: false });

  const server = createServer(createBrokerHandler(broker, () => {}));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  assert.deepEqual(await post("/tabs", { profile: "scratch", conversation: "c", opened: ["older", "not/an id"] }), [200, { ok: true }]);
  assert.deepEqual(await post("/turn-ended", { conversation: "c" }), [200, { ok: true, closed: 1, pending: false }]);
  assert.deepEqual(await post("/turn-ended", { conversation: "b" }), [200, { ok: true, closed: 1, pending: false }]);
  assert.deepEqual([...browser.open.keys()], ["kept"]);
  assert.equal((await post("/turn-ended", { conversation: "../x" }))[0], 400);
  assert.equal((await post("/tabs", { profile: "scratch" }))[0], 400);
});

test("a tab is the last conversation's that acted on it, and a new call of a conversation stops the closing of its last turn", async (t) => {
  const browser = fakeBrowser(["shared", "own", "older"]);
  const harness = fakeHarness();
  let calledMeanwhile = false;
  const broker = createBroker({
    browserProfiles: harness.browserProfiles,
    stop: harness.stop,
    isPinned: () => ({ pinned: false }),
    listPagesFn: async () => [],
    closePageFn: async () => {},
    readAvailableMemoryGBFn: () => 4,
    async openBrowser() {
      // The next turn's first call arrives while the tabs are being closed.
      if (calledMeanwhile) broker.called("a");
      return browser.openBrowser();
    },
  });
  const server = createServer(createBrokerHandler(broker, () => {}));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  await post("/ensure", { profile: "scratch", conversation: "a" });
  await post("/tabs", { profile: "scratch", conversation: "a", opened: ["shared", "own"] });
  // `b` acts on a tab `a` opened: its profile request says so, with no report of its own. A tab no turn opened stays nobody's.
  await post("/ensure", { profile: "scratch", conversation: "b", used: ["shared", "older"] });
  calledMeanwhile = true;
  assert.deepEqual(await broker.endTurn("a"), { closed: 0, pending: true }, "the next turn has begun");
  calledMeanwhile = false;
  assert.deepEqual(await broker.endTurn("a"), { closed: 1, pending: false });
  assert.deepEqual([...browser.open.keys()], ["shared", "older"]);
  assert.deepEqual(await broker.endTurn("b"), { closed: 1, pending: false });
  assert.deepEqual([...browser.open.keys()], ["older"]);
});
