import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureBanks, installBanks } from "./banks.mjs";
import { MEMORY_DEFENSE_POLICY } from "./defense.mjs";

const tenant = (servers) => ({ servers });
const personal = { name: "hindsight", memory: "personal", scope: "user", identity: "t-owner", transport: { url: "http://127.0.0.1:8333/mcp/t-owner/" } };
const group = { name: "team-memory", memory: "group", scope: "install", identity: "t-team" };

test("a fresh installation has two banks: the owner's archive and the group's", () => {
  assert.deepEqual(installBanks(tenant([personal, group])), ["t-owner", "t-team"]);
  assert.deepEqual(installBanks(tenant([personal])), ["t-owner"]);
  assert.deepEqual(installBanks(tenant([])), [], "no memory server, no bank");
  assert.deepEqual(installBanks(tenant([{ ...personal, tags: ["client:x"], name: "hindsight-x" }, personal, group])), ["t-owner", "t-team"], "a tagged mount is the same bank");
});

/** A Hindsight that records what it is asked, answers `/health` after `failures` refusals, and keeps each bank's policy. */
function fake({ failures = 0, persist = true, createStatus = 200 } = {}) {
  const state = { calls: [], banks: {}, health: 0 };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    state.calls.push({ method, url, auth: init.headers?.authorization });
    if (url.endsWith("/health")) return state.health++ < failures ? { ok: false, status: 503 } : { ok: true, status: 200 };
    const bank = decodeURIComponent(url.match(/banks\/([^/]+)/)[1]);
    if (method === "PUT") return { ok: createStatus === 200, status: createStatus, text: async () => "no", json: async () => ({}) };
    if (method === "PATCH") { if (persist) state.banks[bank] = JSON.parse(init.body).updates; return { ok: true, status: 200, text: async () => "", json: async () => ({}) }; }
    return { ok: true, status: 200, text: async () => "", json: async () => ({ config: { memory_defense: state.banks[bank]?.memory_defense ?? null } }) };
  };
  return { state, fetchImpl };
}

test("every bank is created and gets the redaction policy, read back, with Hindsight's own key and straight to Hindsight (the gate refuses a config write on purpose)", async () => {
  const { state, fetchImpl } = fake();
  const made = await ensureBanks({ url: "http://h:1", key: "K", banks: ["a", "b"], fetchImpl, sleep: async () => {} });
  assert.deepEqual(made, ["a", "b"]);
  assert.deepEqual(state.banks.a, MEMORY_DEFENSE_POLICY.updates);
  assert.deepEqual(MEMORY_DEFENSE_POLICY.updates.memory_defense.rules, [{ on: "sensitive_data", action: "redact" }], "redact, not block: the useful part of the memory survives");
  assert.deepEqual(state.calls.filter((c) => c.method !== "GET" || !c.url.endsWith("/health")).map((c) => `${c.method} ${c.url}`), [
    "PUT http://h:1/v1/default/banks/a", "PATCH http://h:1/v1/default/banks/a/config", "GET http://h:1/v1/default/banks/a/config",
    "PUT http://h:1/v1/default/banks/b", "PATCH http://h:1/v1/default/banks/b/config", "GET http://h:1/v1/default/banks/b/config",
  ]);
  assert.ok(state.calls.every((c) => c.url.endsWith("/health") || c.auth === "Bearer K"));
});

test("it waits for Hindsight's first start, and says how long it waited when it never answers", async () => {
  const slow = fake({ failures: 3 });
  let slept = 0;
  await ensureBanks({ url: "http://h:1", key: "K", banks: ["a"], fetchImpl: slow.fetchImpl, sleep: async () => { slept++; } });
  assert.equal(slept, 3);
  const never = fake({ failures: Infinity });
  await assert.rejects(ensureBanks({ url: "http://h:1", key: "K", banks: ["a"], fetchImpl: never.fetchImpl, sleep: async () => {}, timeoutMs: -1 }), /did not answer \/health within 0s/);
});

test("a policy that did not persist, or a bank that could not be made, fails the install with the bank's name", async () => {
  await assert.rejects(ensureBanks({ url: "http://h:1", key: "K", banks: ["a"], ...fake({ persist: false }), sleep: async () => {} }), /Memory Defense did not persist for "a"/);
  await assert.rejects(ensureBanks({ url: "http://h:1", key: "K", banks: ["a"], ...fake({ createStatus: 401 }), sleep: async () => {} }), /creating the bank "a" answered 401/);
});
