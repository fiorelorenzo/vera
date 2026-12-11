import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeTenant } from "@assistant/install/fixture.mjs";
import { chatStrings } from "@assistant/core/chat-strings.mjs";
import { emptyState, messagesFor, owed, readState, runSelfMonitor, settle, step } from "./lib/self-monitor.mjs";

const T = (n) => new Date(Date.UTC(2026, 10, 1, 10, n)).toISOString();
const result = (name, ok, reason = "container is exited") => ({ name, group: "containers", status: ok ? "pass" : "fail", ...(ok ? {} : { reason }) });
const fold = (state, name, ok, minute) => step(state, [result(name, ok)], { now: T(minute), ran: ["containers"] });

test("a check must fail twice in a row to be broken, and a single failed pass is never told", () => {
  let state = fold(emptyState(), "assistant-pages", true, 0);
  state = fold(state, "assistant-pages", false, 1);
  assert.deepEqual(owed(state), []);
  state = fold(state, "assistant-pages", true, 2);
  state = fold(state, "assistant-pages", false, 3);
  assert.deepEqual(owed(state), [], "a pass in between starts the count again");
  state = fold(state, "assistant-pages", false, 4);
  assert.deepEqual(owed(state).map((e) => [e.name, e.kind, e.reason]), [["assistant-pages", "down", "container is exited"]]);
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
  const one = messagesFor([{ name: "assistant-pages", kind: "down", reason: "container is exited" }], { words: en, persona: "Vera", now: 1 });
  assert.equal(one.length, 1);
  assert.equal(one[0].payload.text, "assistant-pages is not working: container is exited.");
  assert.equal(one[0].payload.from, "Vera · installation check");
  assert.equal(one[0].payload.path, "/settings?area=features");
  const back = messagesFor([{ name: "assistant-pages", kind: "up", reason: null }], { words: en, persona: "Vera", now: 1 });
  assert.equal(back[0].payload.text, "assistant-pages is working again.");
  assert.equal(back[0].payload.tag, one[0].payload.tag, "the recovery replaces the break on the device");
  const many = messagesFor(["a", "b", "c", "d", "e", "f"].map((name) => ({ name, kind: "down", reason: "container is exited" })), { words: en, persona: "Vera", now: 1 });
  assert.equal(many.length, 1);
  assert.equal(many[0].payload.text, "6 parts of the installation are not working:\n- a: container is exited\n- b: container is exited\n- c: container is exited\n- d: container is exited\n- and 2 more");
  const it = messagesFor([{ name: "assistant-pages", kind: "down", reason: "container is exited" }], { words: chatStrings("it").health, persona: "Vera", now: 1 });
  assert.equal(it[0].payload.text, "assistant-pages non funziona: container is exited.");
});

/** The whole pass, with the daemon and the push stubbed: what the owner's phone receives over a sequence of passes. */
function harness(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "self-monitor-"));
  const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { t.access.ownerUserId = "owner-1"; });
  const pushed = [];
  const up = new Set();
  const state = { push: async (payload) => ({ sent: 1, failed: [] }), ...over };
  let minute = 0;
  const pass = async () => {
    minute += 1;
    const seen = new Map([...up].map((name) => [name, { state: "running", health: null }]));
    await runSelfMonitor({
      repoRoot: "/opt/assistant",
      tenant: tenant.id,
      env: { ASSISTANT_CLIENTS_DIR: "/nonexistent" },
      deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 10, minute)), ps: async () => seen, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (payload, opts) => { pushed.push({ payload, opts }); return state.push(payload); } },
    }, () => {});
  };
  return { dir, tenant, pushed, up, pass, state, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const allServices = async (h) => {
  // Every service the tenant expects, as the daemon would show them running.
  const { expectedServices } = await import("@assistant/install/doctor-compose.mjs");
  const { WHERE } = await import("@assistant/install/fixture.mjs");
  for (const name of expectedServices(h.tenant, { ...WHERE, repoRoot: WHERE.repo })) h.up.add(name);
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
    assert.equal(h.pushed[0].payload.text, "assistant-pages is not working: container not created.");
    assert.equal(h.pushed[0].opts.tenant.id, h.tenant.id);
    await h.pass();
    await h.pass();
    assert.equal(h.pushed.length, 1, "still down, already told");
    h.up.add("pages");
    await h.pass();
    assert.equal(h.pushed.length, 1, "one passing pass is not a recovery");
    await h.pass();
    assert.equal(h.pushed.length, 2);
    assert.equal(h.pushed[1].payload.text, "assistant-pages is working again.");
    await h.pass();
    assert.equal(h.pushed.length, 2);
    const last = readState(h.dir);
    assert.equal(last.checks["assistant-pages"].status, "ok");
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
    const run = (ps, minute) => runSelfMonitor({ repoRoot: "/opt/assistant", tenant: tenant.id, env: { ASSISTANT_CLIENTS_DIR: "/nonexistent" }, deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 11, minute)), ps, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (payload) => { h.pushed.push({ payload }); return { sent: 1, failed: [] }; } } }, () => {});
    await run(async () => null, 1);
    await run(async () => null, 2);
    assert.equal(h.pushed.length, 1);
    assert.equal(h.pushed[0].payload.text, "docker is not working: the daemon could not be asked which containers run.");
    assert.ok(Object.keys(readState(dir).checks).includes("assistant-websearch"));
    assert.equal(readState(dir).checks["assistant-websearch"].status, "ok");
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
      await runSelfMonitor({ repoRoot: "/opt/assistant", tenant: tenant.id, env: { ASSISTANT_CLIENTS_DIR: "/nonexistent" }, deps: { resolved: { tenant, tenantDir: "/nonexistent" }, stateDir: dir, now: new Date(Date.UTC(2026, 10, 1, 10, minute)), ps, ingress: async () => ({ status: "pass" }), server: async () => ({ status: "skipped" }), log: () => {}, push: async (p) => { pushed.push(p); return { sent: 1, failed: [] }; } } }, () => {});
    }
    assert.equal(pushed.length, 0);
    assert.ok(owed(readState(dir)).length > 0);
    assert.match(readFileSync(join(dir, "state.json"), "utf8"), /"owes": "down"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
