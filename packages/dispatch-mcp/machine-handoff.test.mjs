// LOR-946: a connected machine's coding agent asks for a screen handoff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { machineHandoff, machineRequester } from "./machine-handoff.mjs";

const caller = { userId: "u-ada", email: "ada@example.com" };
const granted = { granted: true, id: "h1", deadline: "2026-11-22T12:00:00Z", outcome: Promise.resolve() };
const deps = (over = {}) => {
  const calls = { request: [], end: [] };
  return {
    calls,
    deps: {
      profile: "work",
      machine: "ada-laptop",
      caller,
      refusal: () => null,
      requestHandoff: async (a) => (calls.request.push(a), granted),
      endHandoff: async (a) => (calls.end.push(a), { closed: true, profile: a.profile }),
      ...over,
    },
  };
};

test("a machine's request is recorded under the machine, for the person, with no conversation and the window it asked for", async () => {
  const { calls, deps: d } = deps();
  const out = await machineHandoff("request_handoff", { reason: "sign in", page: "https://example.com/login", timeoutMin: 5 }, d);
  assert.deepEqual(calls.request, [{ profile: "work", reason: "sign in", requestedBy: "machine:ada-laptop", conversationId: null, page: "https://example.com/login", userId: "u-ada", timeoutMs: 300_000 }]);
  assert.deepEqual(out, { isError: false, text: JSON.stringify({ granted: true, deadline: granted.deadline }) });
});

test("the person is never silent: only a handoff the person took themselves skips the push, and this one is not recorded as theirs", async () => {
  const { calls, deps: d } = deps();
  await machineHandoff("request_handoff", { reason: "sign in" }, d);
  assert.notEqual(calls.request[0].requestedBy, "person");
  assert.equal("timeoutMs" in calls.request[0], false, "no window asked for: the service's own");
});

test("the service's refusal is passed through in its words", async () => {
  const { deps: d } = deps({ requestHandoff: async () => ({ granted: false, reason: "the browser handoff is in use right now, try again in a few minutes" }) });
  const out = await machineHandoff("request_handoff", { reason: "sign in" }, d);
  assert.deepEqual(JSON.parse(out.text), { granted: false, reason: "the browser handoff is in use right now, try again in a few minutes" });
  assert.equal(out.isError, false);
});

test("a profile the person may not use is refused before any handoff is made, for a request and for an end", async () => {
  const { calls, deps: d } = deps({ refusal: () => "this browser profile is not available to this account" });
  const asked = await machineHandoff("request_handoff", { reason: "sign in" }, d);
  assert.deepEqual(JSON.parse(asked.text), { granted: false, reason: "this browser profile is not available to this account" });
  const ended = await machineHandoff("end_handoff", {}, d);
  assert.deepEqual(JSON.parse(ended.text), { closed: false, reason: "this browser profile is not available to this account" });
  assert.deepEqual([calls.request.length, calls.end.length], [0, 0]);
});

test("end closes only what this machine opened: the requester it names is the machine's", async () => {
  const { calls, deps: d } = deps();
  const out = await machineHandoff("end_handoff", {}, d);
  assert.deepEqual(calls.end, [{ profile: "work", requester: "machine:ada-laptop", caller }]);
  assert.deepEqual(JSON.parse(out.text), { closed: true, profile: "work" });
});

test("no reason, a window out of range, a name that is no machine and an unknown tool are errors, and nothing is opened", async () => {
  const { calls, deps: d } = deps();
  assert.equal((await machineHandoff("request_handoff", {}, d)).isError, true);
  for (const timeoutMin of [0, 0.5, 61, "soon", NaN]) assert.equal((await machineHandoff("request_handoff", { reason: "x", timeoutMin }, d)).isError, true, String(timeoutMin));
  assert.equal((await machineHandoff("request_handoff", { reason: "x" }, { ...d, machine: "../x" })).isError, true);
  assert.equal((await machineHandoff("list_runs", {}, d)).isError, true);
  assert.equal(calls.request.length, 0);
});

test("machineRequester accepts a machine id and nothing else", () => {
  assert.equal(machineRequester("ada-laptop"), "machine:ada-laptop");
  for (const bad of [undefined, "", "Ada", "a b", "x".repeat(41), "-x", "../x"]) assert.equal(machineRequester(bad), null, String(bad));
});
