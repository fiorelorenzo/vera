// two users' notifier passes stay apart: own state file, own schedules, own sender.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetGone, resolvePasses, sendFor } from "./passes.mjs";
import { tick } from "./tick.mjs";
import { deliver } from "./notify.mjs";

const A = "000000000000000000000001";
const B = "000000000000000000000002";
const team = (over = {}) => ({
  id: "t",
  access: { owner: "a@example.com", ownerUserId: A },
  credentials: { TA: "a.token", TB: "b.token" },
  inbox: { senders: [{ name: "a", userId: A, tokenRef: "TA" }, { name: "b", userId: B, tokenRef: "TB" }] },
  ...over,
});
const T = (min) => new Date(Date.UTC(2026, 9, 5, 9, min));

test("one pass per inbox user, each with its own state file", () => {
  const passes = resolvePasses({ tenant: team(), stateDir: "/s" });
  assert.deepEqual(passes, [
    { ownerUserId: A, statePath: `/s/routine-notify.${A}.json` },
    { ownerUserId: B, statePath: `/s/routine-notify.${B}.json` },
  ]);
  assert.equal(resolvePasses({ tenant: team(), stateDir: "/s", userId: B }).length, 1, "a unit that pins a user runs that user only");
  assert.throws(() => resolvePasses({ tenant: team(), stateDir: "/s", userId: "nobody" }), /matches no inbox.senders entry/);
  assert.throws(() => resolvePasses({ tenant: team({ inbox: { senders: [{ name: "x", userId: "../x", tokenRef: "TA" }] } }), stateDir: "/s" }), /cannot name a state file/);
  assert.throws(() => resolvePasses({ tenant: team({ inbox: { senders: [] } }), stateDir: "/s" }), /no inbox.senders/);
});

test("two users: each pass reads its own runs and posts to its own user only, each in its own state file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notify-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tenant = team();
  const posted = [];
  const say = async (args, deps) => { posted.push({ ...args, tenant: deps?.tenant === tenant }); };
  const strings = { from: "Schedules" };
  const runsOf = { [A]: { _id: "ra", scheduleId: "sa", status: "success", updatedAt: T(20), conversationId: "ca" }, [B]: { _id: "rb", scheduleId: "sb", status: "success", updatedAt: T(20), conversationId: "cb" } };
  const stores = Object.fromEntries([A, B].map((id) => [id, {
    runsSince: async () => [runsOf[id]],
    disabledSchedules: async () => [],
    scheduleNames: async () => ({ sa: "Alpha", sb: "Beta" }),
  }]));
  const passes = resolvePasses({ tenant, stateDir: dir });
  for (const [min, label] of [[10, "first start"], [30, "second"]]) {
    for (const pass of passes) {
      await tick({ store: stores[pass.ownerUserId], send: sendFor({ say, strings, tenant, userId: pass.ownerUserId }), statePath: pass.statePath, now: () => T(min), strings: undefined });
    }
    if (label === "first start") assert.deepEqual(posted, [], "nothing is replayed on a first start");
  }
  assert.deepEqual(posted.map((p) => [p.userId, p.conversationId]).sort(), [[A, "ca"], [B, "cb"]]);
  assert.ok(posted.every((p) => p.tenant), "the sender is resolved from the tenant, per user");
  assert.deepEqual(readdirSync(dir).sort(), [`routine-notify.${A}.json`, `routine-notify.${B}.json`]);
  assert.notEqual(readFileSync(join(dir, `routine-notify.${A}.json`), "utf8"), readFileSync(join(dir, `routine-notify.${B}.json`), "utf8"), "each user's cursor and told set are their own");
  assert.equal(existsSync(join(dir, "routine-notify.json")), false);
});

test("a notice with nowhere to go does not hold back the ones after it; any other failure does", async () => {
  const sent = [];
  const logged = [];
  let failure = Object.assign(new Error("reached no device"), { code: "no-device" });
  const say = async ({ text, conversationId }) => {
    if (!conversationId) throw failure;
    sent.push(text);
  };
  const send = sendFor({ say, strings: { from: "Routines" }, tenant: team(), userId: A, log: (e) => logged.push(e) });
  const plan = { recovered: [], messages: [{ text: "schedule switched off", apply: () => {} }, { text: "run finished", conversationId: "c1", apply: () => {} }] };
  const state = { cursor: null, seen: [], lastOutcome: {}, disabled: [] };
  assert.deepEqual(await deliver({ plan, state, send }).then(({ sent: n, failed }) => [n, failed]), [2, null]);
  assert.deepEqual(sent, ["run finished"]);
  assert.equal(logged.length, 1);
  failure = new Error("inbox refused the message (500)");
  assert.equal((await deliver({ plan, state, send })).failed, "inbox refused the message (500)");
});

test("a push alone that every device refused is sent again, for an hour; one that reached a device or had none is not", async () => {
  let push;
  const send = sendFor({ say: async () => ({ push }), strings: { from: "Schedules" }, tenant: team(), userId: A });
  const until = new Date(Date.UTC(2026, 9, 5, 10));
  const plan = { recovered: [], messages: [{ text: null, pushOnly: true, until, conversationId: "c1", apply: (s) => s.seen.push("r1") }] };
  const at = async (now) => deliver({ plan, state: { seen: [], disabled: [], lastOutcome: {} }, send, now });
  push = { sent: 0, failed: ["503"] };
  const early = await at(new Date(until.getTime() - 1));
  assert.deepEqual([early.sent, early.state.seen], [0, []]);
  assert.match(early.failed, /refused: 503/);
  assert.deepEqual((await at(until)).state.seen, ["r1"], "given up, so what is behind it goes out");
  for (const outcome of [{ sent: 1, failed: ["503"] }, { sent: 0, reason: "no subscriptions recorded" }]) {
    push = outcome;
    assert.equal((await at(new Date(0))).failed, null);
  }
});

test("an erased account gets no pass and keeps no state, one whose sender was only removed keeps its own", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "routine-gone-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  for (const id of ["ada", "bea", "dan"]) writeFileSync(join(stateDir, `routine-notify.${id}.json`), "{}");
  const gone = await forgetGone({ stateDir, passes: [{ ownerUserId: "ada" }, { ownerUserId: "bea" }], exists: async () => ["bea", "dan"] });
  assert.deepEqual([...gone], ["ada"], "her sender is still in the file the service started with");
  assert.deepEqual(readdirSync(stateDir).sort(), ["routine-notify.bea.json", "routine-notify.dan.json"]);
});
