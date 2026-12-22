import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeTenant } from "../../install/fixture.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { markSeen } from "../../shared/tool-watch.mjs";
import { emptyState, messagesFor, owed, readState, runSelfMonitor, settle, step, watchRows } from "./self-monitor.mjs";

const T = (n) => new Date(Date.UTC(2026, 10, 1, 10, n)).toISOString();
const result = (name, ok, reason = "container is exited") => ({ name, group: "containers", status: ok ? "pass" : "fail", ...(ok ? {} : { reason }) });
const fold = (state, name, ok, minute) => step(state, [result(name, ok)], { now: T(minute), ran: ["containers"] });

test("a check must fail twice in a row to be broken, and a single failed pass is never told", () => {
  let state = fold(emptyState(), "vera-pages", true, 0);
  state = fold(state, "vera-pages", false, 1);
  assert.deepEqual(owed(state), []);
  state = fold(state, "vera-pages", true, 2);
  state = fold(state, "vera-pages", false, 3);
  assert.deepEqual(owed(state), [], "a pass in between starts the count again");
  state = fold(state, "vera-pages", false, 4);
  assert.deepEqual(owed(state).map((e) => [e.name, e.kind, e.reason]), [["vera-pages", "down", "container is exited"]]);
});

test("a break is owed until it is told, then never again while it lasts; the recovery needs two passes and is owed once", () => {
  let state = fold(fold(fold(emptyState(), "a", true, 0), "a", false, 1), "a", false, 2);
  state = settle(state, [{ name: "a", kind: "down" }]);
  state = fold(fold(state, "a", false, 3), "a", false, 4);
  assert.deepEqual(owed(state), [], "still broken, already told");
  state = fold(state, "a", true, 5);
  assert.deepEqual(owed(state), [], "one pass is not a recovery");
  assert.equal(state.checks.a.reason, "container is exited", "and until it is, the panel still says why");
  state = fold(state, "a", false, 6);
  state = fold(fold(state, "a", true, 7), "a", true, 8);
  assert.deepEqual(owed(state).map((e) => e.kind), ["up"]);
  state = settle(state, [{ name: "a", kind: "up" }]);
  assert.deepEqual(owed(fold(state, "a", true, 9)), []);
});

test("a break that healed before the owner was told is not announced as a recovery", () => {
  let state = fold(fold(fold(emptyState(), "a", true, 0), "a", false, 1), "a", false, 2);
  assert.equal(owed(state).length, 1);
  state = fold(fold(state, "a", true, 3), "a", true, 4);
  assert.deepEqual(owed(state), []);
});

test("a check that is no longer asked about is forgotten, and one of a group not asked this pass is kept", () => {
  let state = step(emptyState(), [result("a", true), { ...result("s", true), group: "servers" }], { now: T(0), ran: ["containers", "servers"] });
  state = step(state, [result("b", true)], { now: T(1), ran: ["containers"] });
  assert.deepEqual(Object.keys(state.checks).sort(), ["b", "s"]);
});

test("the words: one check in the check's own sentence, several as one list, in the tenant's language", () => {
  const en = chatStrings("en").health;
  const one = messagesFor([{ name: "vera-pages", kind: "down", reason: "container is exited" }], { words: en, persona: "Vera", now: 1 });
  assert.equal(one.length, 1);
  assert.equal(one[0].payload.text, "vera-pages is not working: container is exited.");
  assert.equal(one[0].payload.from, "Vera · installation check");
  assert.equal(one[0].payload.path, "/settings?area=features");
  const back = messagesFor([{ name: "vera-pages", kind: "up", reason: null }], { words: en, persona: "Vera", now: 1 });
  assert.equal(back[0].payload.text, "vera-pages is working again.");
  assert.equal(back[0].payload.tag, one[0].payload.tag, "the recovery replaces the break on the device");
  const many = messagesFor(["a", "b", "c", "d", "e", "f"].map((name) => ({ name, kind: "down", reason: "container is exited" })), { words: en, persona: "Vera", now: 1 });
  assert.equal(many.length, 1);
  assert.equal(many[0].payload.text, "6 parts of the installation are not working:\n- a: container is exited\n- b: container is exited\n- c: container is exited\n- d: container is exited\n- and 2 more");
  const it = messagesFor([{ name: "vera-pages", kind: "down", reason: "container is exited" }], { words: chatStrings("it").health, persona: "Vera", now: 1 });
  assert.equal(it[0].payload.text, "vera-pages non funziona: container is exited.");
});

/** The whole pass, with the daemon and the push stubbed: what the owner's phone receives over a sequence of passes. */
function harness(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-"));
  const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { t.access.ownerUserId = "owner-1"; });
  const pushed = [];
  const up = new Set();
  // Services the daemon shows as exited, and what the activator says of the request-only ones (`undefined`: not asked).
  const stopped = new Set();
  const activator = { status: undefined };
  const state = { push: async (payload) => ({ sent: 1, failed: [] }), ...over };
  let minute = 0;
  const pass = async () => {
    minute += 1;
    const seen = new Map([...[...up].map((name) => [name, { state: "running", health: null }]), ...[...stopped].map((name) => [name, { state: "exited", health: null }])]);
    await runSelfMonitor({
      repoRoot: "/opt/vera",
      tenant: tenant.id,
      env: { VERA_CLIENTS_DIR: "/nonexistent" },
      deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 10, minute)), ps: async () => seen, lazy: async () => activator.status, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (payload, opts) => { pushed.push({ payload, opts }); return state.push(payload); } },
    }, () => {});
  };
  return { dir, tenant, pushed, up, stopped, activator, pass, state, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const allServices = async (h) => {
  // Every service the tenant expects, as the daemon would show them running.
  const { expectedServices } = await import("../../install/doctor-compose.mjs");
  const { WHERE } = await import("../../install/fixture.mjs");
  for (const name of expectedServices(h.tenant, WHERE)) h.up.add(name);
};

test("stopping one service pushes the owner once, and starting it again pushes once more", async () => {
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
    assert.equal(h.pushed[0].payload.text, "vera-pages is not working: container not created.");
    assert.equal(h.pushed[0].opts.tenant.id, h.tenant.id);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1, "still down, already told");
    h.up.add("pages");
    await h.pass();
    assert.equal(h.pushed.length, 1, "one passing pass is not a recovery");
    await h.pass();
    assert.equal(h.pushed.length, 2);
    assert.equal(h.pushed[1].payload.text, "vera-pages is working again.");
    await h.pass();
    assert.equal(h.pushed.length, 2);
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
    await run(async () => null, 2);
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.text, "docker is not working: the daemon could not be asked which containers run.");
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
    for (const minute of [1, 2, 3]) {
      await runSelfMonitor({ repoRoot: "/opt/vera", tenant: tenant.id, env: { VERA_CLIENTS_DIR: "/nonexistent" }, deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 10, minute)), ps, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (p) => { pushed.push(p); return { sent: 1, failed: [] }; } } }, () => {});
    }
    assert.equal(pushed.length, 0);
    assert.ok(owed(readState(dir)).length > 0);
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
    assert.equal(h.pushed[0].payload.text, "vera-pages is not working: container is exited: it did not start on its last request (vera-pages stopped right after it was started (exit code 1)).");
    // The next request starts it: the activator says so, the container runs, and the recovery is told once.
    h.stopped.delete("pages");
    h.up.add("pages");
    h.activator.status = new Map([["pages", { phase: "running", reason: null }]]);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 2);
    assert.equal(h.pushed[1].payload.text, "vera-pages is working again.");
    // A stopped service with an activator that is gone cannot be started by anyone.
    h.up.delete("artifacts");
    h.stopped.add("artifacts");
    h.activator.status = null;
    await h.pass();
    await h.pass();
    assert.match(h.pushed.at(-1).payload.text, /vera-artifacts is not working: container is exited, and the activator that starts it on a request does not answer/);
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
    assert.equal(h.pushed[0].payload.text, "vera-escalation is not working: container is exited.");
  } finally {
    h.done();
  }
});

// Done-when of the watch: a double that renames its tools between two passes; the owner is told once, and somebody looking ends it without a second push.
test("a connector that renames its tools is told once, until somebody looks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-tools-"));
  try {
    const clientsDir = join(dir, "clients");
    mkdirSync(join(clientsDir, "homebase"), { recursive: true });
    writeFileSync(join(clientsDir, "homebase", "tracker"), "made-up-key\n");
    const tracker = { name: "tracker", owner: undefined, approval: { ask: ["delete_*"], deny: [] }, writeTools: [], readTools: [], gateUnclassified: false, auth: { kind: "header", ref: "TRACKER_API_KEY", header: "authorization", scheme: "Bearer" }, transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } };
    const tenant = { id: "homebase", servers: [tracker], voices: [], credentials: { TRACKER_API_KEY: "tracker" } };
    let listed = ["delete_issue", "create_issue"];
    const rows = () => watchRows({ tenant, stateDir: dir, clientsDir, due: true, list: async () => ({ ok: true, tools: listed.map((name) => ({ name })) }) });
    const words = chatStrings("en").health;
    let state = emptyState();
    const pass = async (minute) => {
      state = step(state, (await rows()).map((row) => ({ ...row, group: "tools" })), { now: T(minute), ran: ["tools"] });
      const messages = messagesFor(owed(state), { words, persona: "Vera", now: 1 });
      for (const message of messages) state = settle(state, message.covers);
      return messages.map((message) => message.payload);
    };
    assert.deepEqual(await pass(0), []);
    listed = ["remove_issue", "create_issue"];
    const told = await pass(1);
    assert.equal(told.length, 1);
    assert.equal(told[0].path, "/settings?area=connectors");
    assert.match(told[0].text, /^The tools of tracker changed: rules that match no tool any more: delete_\* /);
    assert.deepEqual(await pass(2), []);
    markSeen(dir, "tracker");
    assert.deepEqual(await pass(3), []);
    assert.deepEqual(await pass(4), [], "somebody who looked is not told that it is well");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
