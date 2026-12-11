import { test } from "node:test";
import assert from "node:assert/strict";
import { create } from "./dispatch-observer.mjs";

const msg = (text, final = false) => ({ type: "message", text, final });
const settle = () => new Promise((r) => setTimeout(r, 20));

test("a worker's own sentence is a milestone, throttled; the report and tool calls are not", async () => {
  let t = 0;
  const said = [];
  const o = create({ identifier: "LOR-1" }, { now: () => t, everyMs: 1000, cap: 2, say: async (m) => said.push(m), chatTarget: () => "conv-1", translate: async (x) => x });
  t = 500; o.onEvent(msg("too soon"));
  t = 1500; o.onEvent({ type: "tool", id: "x", title: "ls" });
  o.onEvent(msg("Reading the config"));
  t = 1600; o.onEvent(msg("throttled: under the interval"));
  t = 3000; o.onEvent(msg("Fixing it"));
  t = 6000; o.onEvent(msg("over the cap"));
  t = 7000; o.onEvent(msg("the report", true));
  await o.flush();
  assert.deepEqual(said.map((s) => s.text), ["**LOR-1** after 00:02: Reading the config", "**LOR-1** after 00:03: Fixing it"]);
  assert.equal(said[0].conversationId, "conv-1");
  assert.equal(said[0].run, "LOR-1");
});

test("a chat that is down, or a translation that fails, never breaks the run", async () => {
  const o = create({ identifier: "LOR-2" }, { now: () => 10_000, everyMs: 0, say: async () => { throw new Error("chat down"); }, chatTarget: () => null, translate: async () => { throw new Error("no gateway"); } });
  o.onEvent(msg("hello"));
  await o.flush();
  const said = [];
  const o2 = create({ identifier: "LOR-3" }, { now: () => 10_000, everyMs: 0, say: async (m) => said.push(m.text), chatTarget: () => null, translate: async () => { throw new Error("no gateway"); } });
  o2.onEvent(msg("untranslated"));
  await o2.flush();
  assert.match(said[0], /untranslated$/, "falls back to the English text");
  await settle();
});

test("a run's milestone is said to the person the run is for, and to the owner (null) when it has none", async () => {
  const said = [];
  const make = (userOf) => create({ identifier: "LOR-4" }, { now: () => 10_000, everyMs: 0, say: async (m) => said.push(m), chatTarget: () => null, userOf, translate: async (x) => x });
  const a = make(() => "u-alice");
  a.onEvent(msg("Reading the config"));
  await a.flush();
  const none = make(() => null);
  none.onEvent(msg("Reading the config"));
  await none.flush();
  assert.deepEqual(said.map((m) => m.userId), ["u-alice", null]);
});
