import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeTenant } from "../../install/fixture.mjs";
import { upForAtMost } from "../../install/doctor-compose.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { markSeen } from "../../shared/tool-watch.mjs";
import { emptyState, messagesFor, owed, readState, runSelfMonitor, settle, step, watchRows } from "./self-monitor.mjs";

const T = (n) => new Date(Date.UTC(2026, 10, 1, 10, n)).toISOString();
/** Long enough after every break of these folds for it to have lasted. */
const LATER = { now: Date.parse(T(59)) };
const result = (name, ok, reason = "container is exited") => ({ name, group: "containers", status: ok ? "pass" : "fail", ...(ok ? {} : { reason }) });
const at = (state, name, ok, minute) => step(state, [result(name, ok)], { now: T(minute), ran: ["containers"] });
/** One pass every five minutes, so a check that fails twice has also lasted long enough to be told. */
const fold = (state, name, ok, pass) => at(state, name, ok, pass * 5);

test("a check must fail twice in a row to be broken, and a single failed pass is never told", () => {
  let state = fold(emptyState(), "vera-pages", true, 0);
  state = fold(state, "vera-pages", false, 1);
  assert.deepEqual(owed(state, LATER), []);
  state = fold(state, "vera-pages", true, 2);
  state = fold(state, "vera-pages", false, 3);
  assert.deepEqual(owed(state, LATER), [], "a pass in between starts the count again");
  state = fold(state, "vera-pages", false, 4);
  assert.deepEqual(owed(state, LATER).map((e) => [e.name, e.kind, e.reason]), [["vera-pages", "down", "container is exited"]]);
});

test("a break is owed until it is told, then never again while it lasts; the recovery needs two passes and is owed once", () => {
  let state = fold(fold(fold(emptyState(), "a", true, 0), "a", false, 1), "a", false, 2);
  state = settle(state, [{ name: "a", kind: "down" }]);
  state = fold(fold(state, "a", false, 3), "a", false, 4);
  assert.deepEqual(owed(state, LATER), [], "still broken, already told");
  state = fold(state, "a", true, 5);
  assert.deepEqual(owed(state, LATER), [], "one pass is not a recovery");
  assert.equal(state.checks.a.reason, "container is exited", "and until it is, the panel still says why");
  state = fold(state, "a", false, 6);
  state = fold(fold(state, "a", true, 7), "a", true, 8);
  assert.deepEqual(owed(state, LATER).map((e) => e.kind), ["up"]);
  state = settle(state, [{ name: "a", kind: "up" }]);
  assert.deepEqual(owed(fold(state, "a", true, 9), LATER), []);
});

test("a break that healed before the owner was told is not announced as a recovery", () => {
  let state = fold(fold(fold(emptyState(), "a", true, 0), "a", false, 1), "a", false, 2);
  assert.equal(owed(state, LATER).length, 1);
  state = fold(fold(state, "a", true, 3), "a", true, 4);
  assert.deepEqual(owed(state, LATER), []);
});

test("a check that is no longer asked about is forgotten, and one of a group not asked this pass is kept", () => {
  let state = step(emptyState(), [result("a", true), { ...result("s", true), group: "servers" }], { now: T(0), ran: ["containers", "servers"] });
  state = step(state, [result("b", true)], { now: T(1), ran: ["containers"] });
  assert.deepEqual(Object.keys(state.checks).sort(), ["b", "s"]);
});

test("the words: one part by the name a person uses and what stops with it, several in one list; a part that is back takes the notification down", () => {
  const tenant = { locale: { default: "en" }, servers: [{ name: "linear", title: { en: "Linear", it: "Linear" } }], code: { installations: [{ id: "lin", tracker: "linear" }] } };
  const broken = { checks: {}, tenant, words: notificationsIn("en") };
  const down = (name, group = "containers") => ({ name, group, kind: "down" });
  const said = (event, over = broken) => {
    const [{ payload }] = messagesFor([event], over);
    return [payload.from, payload.text, payload.path];
  };
  assert.deepEqual(said(down("vera-pages")), ["Pages is not working", "Published pages do not open.", "/settings?area=features"]);
  assert.deepEqual(said(down("code tracker lin", "code")).slice(0, 2), ["Linear disconnected", "Vera Code receives no cards."]);
  assert.deepEqual(said(down("linear", "servers")).slice(0, 2), ["Linear disconnected", "Chats cannot use it."]);
  assert.deepEqual(said(down("vera-pages"), { ...broken, words: notificationsIn("it"), tenant: { locale: { default: "it" } } }).slice(0, 2), ["Pagine: non funziona", "Le pagine pubblicate non si aprono."]);

  const many = messagesFor([down("vera-pages"), down("vera-websearch")], broken);
  assert.deepEqual([many.length, many[0].payload.from, many[0].payload.text], [1, "2 parts are not working", "Pages, Web search"]);
  const tag = many[0].payload.tag;
  const told = { told: true, status: "broken", group: "containers", tag };
  const [next] = messagesFor([down("vera-watch")], { ...broken, checks: { "vera-pages": told } });
  assert.deepEqual([next.payload.tag, next.payload.text], [tag, "Watches, Pages"], "a later fault replaces the notification and keeps what is still down");

  const checks = { a: told, b: told };
  const [first] = messagesFor([{ name: "a", kind: "up" }], { ...broken, checks });
  assert.deepEqual([first.payload, first.close], [undefined, undefined], "b is still down");
  const [last] = messagesFor([{ name: "b", kind: "up" }], { ...broken, checks: { a: { told: false }, b: told } });
  assert.deepEqual([last.payload, last.close], [undefined, [tag]]);
});

test("a break is told once it has lasted five minutes, counted from the end of the last change to the installation", () => {
  let state = at(emptyState(), "a", false, 1);
  const told = (quietUntil) => owed(state, { now: Date.parse(state.at), quietUntil }).length;
  const seen = [];
  for (let minute = 2; minute <= 6; minute += 1) {
    state = at(state, "a", false, minute);
    seen.push(told());
  }
  assert.equal(state.checks.a.status, "broken", "Settings says so long before the phone");
  assert.deepEqual(seen, [0, 0, 0, 0, 1]);
  assert.deepEqual([told(Date.parse(T(6))), told(Date.parse(T(2)))], [0, 0], "a change of the installation starts the five minutes again");
  state = at(state, "a", true, 7);
  assert.equal(told(), 0, "a part that has just passed is not told as down");
});

/** The whole pass, with the daemon and the push stubbed: what the owner's phone receives over a sequence of passes. */
function harness(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-"));
  const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { t.access.ownerUserId = "owner-1"; });
  const pushed = [];
  const closed = [];
  const up = new Set();
  // Services the daemon shows as exited, and what the activator says of the request-only ones (`undefined`: not asked).
  const stopped = new Set();
  const activator = { status: undefined };
  const state = { push: async (payload) => ({ sent: 1, failed: [] }), ...over };
  let minute = 0;
  const pass = async (given = {}) => {
    // Five minutes apart, so a check that fails twice has also lasted long enough to be told.
    minute += 5;
    const seen = given.seen ?? new Map([...[...up].map((name) => [name, { state: "running", health: null }]), ...[...stopped].map((name) => [name, { state: "exited", health: null }])]);
    await runSelfMonitor({
      repoRoot: "/opt/vera",
      tenant: tenant.id,
      env: { VERA_CLIENTS_DIR: "/nonexistent" },
      deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, maintenanceDir: join(dir, "maintenance"), now: given.now ?? new Date(Date.UTC(2026, 10, 1, 10, minute)), ps: async () => seen, lazy: async () => activator.status, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (payload, opts) => { pushed.push({ payload, opts }); return state.push(payload); }, close: async (tags) => { closed.push(tags); } },
    }, () => {});
  };
  return { dir, tenant, pushed, closed, up, stopped, activator, pass, state, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const allServices = async (h) => {
  // Every service the tenant expects, as the daemon would show them running.
  const { expectedServices } = await import("../../install/doctor-compose.mjs");
  const { WHERE } = await import("../../install/fixture.mjs");
  for (const name of expectedServices(h.tenant, WHERE)) h.up.add(name);
};

test("stopping one service pushes the owner once, and starting it again takes the notification down", async () => {
  const h = harness();
  try {
    await allServices(h);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 0, "a healthy installation says nothing");
    h.up.delete("pages");
    await h.pass();
    assert.equal(h.pushed.length, 0, "one failed pass is not enough");
    await h.pass();
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.from, "Pages is not working");
    assert.equal(h.pushed[0].opts.tenant.id, h.tenant.id);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1, "still down, already told");
    h.up.add("pages");
    await h.pass();
    assert.equal(h.pushed.length, 1, "one passing pass is not a recovery");
    await h.pass();
    assert.equal(h.pushed.length, 1, "a recovery pushes nothing");
    assert.deepEqual(h.closed, [[h.pushed[0].payload.tag]]);
    await h.pass();
    assert.equal(h.closed.length, 1);
    const last = readState(h.dir);
    assert.equal(last.checks["vera-pages"].status, "ok");
  } finally {
    h.done();
  }
});

test("a service that flaps never reaches the owner", async () => {
  const h = harness();
  try {
    await allServices(h);
    await h.pass();
    for (let i = 0; i < 6; i += 1) {
      h.up.delete("pages");
      await h.pass();
      h.up.add("pages");
      await h.pass();
    }
    assert.equal(h.pushed.length, 0);
  } finally {
    h.done();
  }
});

test("a push that reached no device is tried again on the next pass, once it works it is told once", async () => {
  let reach = false;
  const h = harness({ push: async () => (reach ? { sent: 1, failed: [] } : { sent: 0, failed: ["410 gone"] }) });
  try {
    await allServices(h);
    await h.pass();
    h.up.delete("pages");
    await h.pass();
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 2, "tried at the second failure and again at the third");
    reach = true;
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 3, "delivered on the next try, then not repeated");
  } finally {
    h.done();
  }
});

test("a daemon that cannot be asked is one check of its own and the containers keep their last result", async () => {
  const h = harness();
  try {
    await allServices(h);
    await h.pass();
    const { dir, tenant } = h;
    const run = (ps, minute) => runSelfMonitor({ repoRoot: "/opt/vera", tenant: tenant.id, env: { VERA_CLIENTS_DIR: "/nonexistent" }, deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 11, minute)), ps, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (payload) => { h.pushed.push({ payload }); return { sent: 1, failed: [] }; } } }, () => {});
    await run(async () => null, 1);
    await run(async () => null, 7);
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.from, "Vera's services is not working");
    assert.ok(Object.keys(readState(dir).checks).includes("vera-websearch"));
    assert.equal(readState(dir).checks["vera-websearch"].status, "ok");
  } finally {
    h.done();
  }
});

test("with no owner user id nothing is pushed and the change stays owed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } });
    assert.equal(tenant.access.ownerUserId, undefined);
    const pushed = [];
    const ps = async () => new Map();
    for (const minute of [1, 7, 13]) {
      await runSelfMonitor({ repoRoot: "/opt/vera", tenant: tenant.id, env: { VERA_CLIENTS_DIR: "/nonexistent" }, deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 10, minute)), ps, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (p) => { pushed.push(p); return { sent: 1, failed: [] }; } } }, () => {});
    }
    assert.equal(pushed.length, 0);
    assert.ok(owed(readState(dir), LATER).length > 0);
    assert.match(readFileSync(join(dir, "state.json"), "utf8"), /"owes": "down"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const idle = (...names) => new Map(names.map((name) => [name, { phase: "stopped", reason: null }]));

test("a request-only service that the activator has stopped while idle is healthy for as long as it is idle, and says nothing to the owner", async () => {
  const h = harness();
  try {
    await allServices(h);
    for (const name of ["pages", "artifacts", "websearch"]) {
      assert.ok(h.up.delete(name), `the standard tenant runs ${name}`);
      h.stopped.add(name);
    }
    h.activator.status = idle(...h.stopped);
    for (let i = 0; i < 5; i += 1) await h.pass();
    assert.equal(h.pushed.length, 0, "an idle service is the design, not a failure");
    assert.equal(Object.values(readState(h.dir).checks).filter((c) => c.status === "broken").length, 0);
  } finally {
    h.done();
  }
});

test("a request-only service that is stopped and failed to start on its last request, or whose activator does not answer, is broken: the owner is told, in the activator's words", async () => {
  const h = harness();
  try {
    await allServices(h);
    h.up.delete("pages");
    h.stopped.add("pages");
    h.activator.status = new Map([["pages", { phase: "failed", reason: "vera-pages stopped right after it was started (exit code 1)" }]]);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.from, "Pages is not working");
    assert.match(readState(h.dir).checks["vera-pages"].reason, /it did not start on its last request \(vera-pages stopped right after it was started/);
    // The next request starts it: the activator says so, the container runs, and the notification is taken down.
    h.stopped.delete("pages");
    h.up.add("pages");
    h.activator.status = new Map([["pages", { phase: "running", reason: null }]]);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1);
    assert.deepEqual(h.closed, [[h.pushed[0].payload.tag]]);
    // A stopped service with an activator that is gone cannot be started by anyone.
    h.up.delete("artifacts");
    h.stopped.add("artifacts");
    h.activator.status = null;
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.at(-1).payload.from, "Artifacts is not working");
    assert.match(readState(h.dir).checks["vera-artifacts"].reason, /the activator that starts it on a request does not answer/);
  } finally {
    h.done();
  }
});

test("a service that always runs is broken when it is stopped, whatever the activator says", async () => {
  const h = harness();
  try {
    await allServices(h);
    h.up.delete("escalation");
    h.stopped.add("escalation");
    h.activator.status = idle("escalation");
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.from, "Questions and approvals is not working");
  } finally {
    h.done();
  }
});

// Done-when of the watch: a double that renames its tools between two passes; it is marked for Settings, and nothing is pushed.
test("a connector that renames its tools is marked until somebody looks, and pushes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-tools-"));
  try {
    const clientsDir = join(dir, "clients");
    mkdirSync(join(clientsDir, "homebase"), { recursive: true });
    writeFileSync(join(clientsDir, "homebase", "tracker"), "made-up-key\n");
    const tracker = { name: "tracker", owner: undefined, approval: { ask: ["delete_*"], deny: [] }, writeTools: [], readTools: [], gateUnclassified: false, auth: { kind: "header", ref: "TRACKER_API_KEY", header: "authorization", scheme: "Bearer" }, transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } };
    const tenant = { id: "homebase", servers: [tracker], voices: [], credentials: { TRACKER_API_KEY: "tracker" } };
    let listed = ["delete_issue", "create_issue"];
    const rows = () => watchRows({ tenant, stateDir: dir, clientsDir, due: true, list: async () => ({ ok: true, tools: listed.map((name) => ({ name })) }) });
    const words = notificationsIn("en");
    let state = emptyState();
    const pass = async (minute) => {
      state = step(state, (await rows()).map((row) => ({ ...row, group: "tools" })), { now: T(minute), ran: ["tools"] });
      const messages = messagesFor(owed(state, LATER), { checks: state.checks, words, now: 1 });
      for (const message of messages) state = settle(state, message.covers);
      return messages.filter((message) => message.payload || message.close);
    };
    assert.deepEqual(await pass(0), []);
    listed = ["remove_issue", "create_issue"];
    assert.deepEqual(await pass(1), []);
    assert.equal((await rows())[0].status, "fail");
    assert.deepEqual(await pass(2), []);
    markSeen(dir, "tracker");
    assert.deepEqual(await pass(3), []);
    assert.deepEqual(await pass(4), [], "nothing to take down once somebody looked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a service that keeps restarting is told once, whatever its pace, and a change, an idle service or a single restart tells nothing", async () => {
  /** One pass a minute for `minutes`; `status(second)` gives what the daemon says of `pages` at that second. */
  const watch = async (minutes, status, name = "pages", during = () => {}) => {
    const h = harness();
    const told = [];
    try {
      await allServices(h);
      for (let minute = 0; minute < minutes; minute += 1) {
        during(minute, h.dir);
        const seen = new Map([...h.up].map((each) => [each, { id: each, state: "running", health: null, upFor: null }]));
        const said = status(minute * 60);
        seen.set(name, { id: said.id ?? name, state: said.state ?? "running", health: null, upFor: upForAtMost(said.status) });
        await h.pass({ now: new Date(Date.UTC(2026, 10, 1, 10, minute)), seen });
        if (h.pushed.length > told.length) told.push(minute);
      }
      return { told, closed: h.closed.length, check: readState(h.dir).checks[`vera-${name}`] };
    } finally {
      h.done();
    }
  };
  /** The daemon's words for a container that has run this many seconds. */
  const up = (seconds) => ({ status: seconds < 1 ? "Up Less than a second" : seconds < 60 ? `Up ${seconds} seconds` : seconds < 120 ? "Up About a minute" : `Up ${Math.floor(seconds / 60)} minutes` });

  const fast = await watch(30, (at) => up((at + 7) % 20));
  assert.equal(fast.told.length, 1, "running at every look, and told once");
  assert.match(fast.check.reason, /keeps restarting/);
  for (const lives of [61, 100, 170, 240, 285]) assert.equal((await watch(60, (at) => up((at + 5) % lives))).told.length, 1, `one that lives ${lives} seconds each time`);
  assert.equal((await watch(30, () => ({ state: "restarting", status: "Restarting (1) 5 seconds ago" }))).told.length, 1);

  const healed = await watch(40, (at) => (at < 900 ? up((at + 7) % 20) : up(at - 900)));
  assert.deepEqual([healed.told.length, healed.closed, healed.check.status], [1, 1, "ok"], "told, and taken down once it stays up");

  const calm = {
    "two restarts, each seen in seconds and then as about a minute": (at) => up(at < 300 ? at + 600 : at < 480 ? at - 280 : at - 460),
    "three quick restarts, then up": (at) => up(at < 180 ? (at + 7) % 20 : at - 175),
    "made anew each time": (at) => ({ ...up(7), id: `made-${at}` }),
  };
  for (const [what, status] of Object.entries(calm)) {
    const { told, check } = await watch(30, status);
    assert.deepEqual([told.length, check.reason], [0, null], what);
  }
  const idle = await watch(30, (at) => (at % 180 ? up((at % 180) - 53) : { state: "exited", status: "Exited (0) 9 seconds ago" }));
  assert.doesNotMatch(idle.check.reason ?? "", /restarting/, "stopped while idle and started by a request");

  // Four changes in a row, each restarting the service and still working when it is looked at.
  const hold = (minute, dir) => {
    mkdirSync(join(dir, "maintenance"), { recursive: true });
    const at = new Date(Date.UTC(2026, 10, 1, 10, minute)).toISOString();
    writeFileSync(join(dir, "maintenance", "up-1.json"), JSON.stringify({ startedAt: at, heartbeat: at, ...(minute >= 4 ? { endedAt: new Date(Date.UTC(2026, 10, 1, 10, 4)).toISOString() } : {}) }));
  };
  const changing = await watch(30, (at) => up(at < 240 ? 7 : at - 233), "pages", hold);
  assert.deepEqual([changing.told.length, changing.check.reason], [0, null]);

  // Down for the ten minutes of a change and for four after it: nothing is told, by the whole pass and not only by `owed`.
  const update = (minute, dir) => {
    mkdirSync(join(dir, "maintenance"), { recursive: true });
    const beat = new Date(Date.UTC(2026, 10, 1, 10, Math.min(minute, 10))).toISOString();
    writeFileSync(join(dir, "maintenance", "update-1.json"), JSON.stringify({ startedAt: beat, heartbeat: beat, ...(minute >= 10 ? { endedAt: beat } : {}) }));
  };
  const down = () => ({ state: "exited", status: "Exited (1) 9 seconds ago" });
  assert.deepEqual((await watch(14, down, "pages", update)).told, []);
  assert.equal((await watch(18, down, "pages", update)).told.length, 1, "still down five minutes after it ended");
});
