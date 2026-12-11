// LOR-1120: how the dispatch service learns how a run's person wants their assignment to ask for approval: the Settings service's route as that person (a signed identity of audience
// `settings`), and an answer that is not what that route says is no answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyIdentity } from "@assistant/core/identity.mjs";
import { createApprovalRoute } from "./approval-route.mjs";

const KEY = "k".repeat(48);
const answer = (effective, status = 200) => ({ status, json: async () => ({ effective }) });
const EFFECTIVE = { mode: "always-ask", ask: ["git push*"], allow: ["pnpm test*"], restrictedFolders: ["~/private-notes"] };

function rig(respond, { key = KEY, bearer = "b".repeat(40) } = {}) {
  const calls = [];
  const route = createApprovalRoute({
    settingsUrl: () => "http://127.0.0.1:8328",
    bearer: () => bearer,
    identityKey: () => key,
    fetch: async (url, init) => { calls.push({ url, init }); return respond(url, init); },
    now: () => 1_700_000_000_000,
  });
  return { route, calls };
}

test("the question is the Settings service's own route, asked as the run's person: their signed identity of audience settings, the service's key, nothing else", async () => {
  const { route, calls } = rig(() => answer(EFFECTIVE));
  assert.deepEqual(await route.inspect({ userId: "u-ann", email: "ann@example.com" }), EFFECTIVE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8328/v1/approvals");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${"b".repeat(40)}`);
  assert.equal(calls[0].init.redirect, "error");
  const identity = verifyIdentity(calls[0].init.headers["x-assistant-identity"], KEY, { aud: "settings", now: 1_700_000_000_000 });
  assert.deepEqual([identity.ok, identity.identity.userId, identity.identity.email, identity.identity.aud], [true, "u-ann", "ann@example.com", "settings"]);
});

test("no key to sign with, a service that does not answer, answers 403 or 404, or answers something that is not a person's settings: no answer", async () => {
  const person = { userId: "u", email: "u@example.com" };
  assert.equal(await rig(() => answer(EFFECTIVE), { key: null }).route.inspect(person), null);
  assert.equal(await rig(() => answer(EFFECTIVE), { bearer: "" }).route.inspect(person), null);
  assert.equal(await rig(() => { throw new Error("ECONNREFUSED"); }).route.inspect(person), null);
  for (const status of [401, 403, 404, 500]) assert.equal(await rig(() => answer(EFFECTIVE, status)).route.inspect(person), null, String(status));
  for (const bad of [undefined, null, {}, { ...EFFECTIVE, mode: "reckless" }, { ...EFFECTIVE, ask: "x" }, { ...EFFECTIVE, allow: undefined }, { ...EFFECTIVE, restrictedFolders: [1] }, { ...EFFECTIVE, ask: ["a\u0000b"] }]) {
    assert.equal(await rig(() => (bad === undefined ? { status: 200, json: async () => ({}) } : answer(bad))).route.inspect(person), null, JSON.stringify(bad));
  }
});

test("what comes back is tidied the way omp reads it, and only the four settings: whatever else the answer carries is dropped", async () => {
  const { route } = rig(() => answer({ ...EFFECTIVE, ask: ["  git   push* ", "git push*"], extra: "x" }));
  assert.deepEqual(await route.inspect({ userId: "u", email: "u@example.com" }), { ...EFFECTIVE, ask: ["git push*"] });
});
