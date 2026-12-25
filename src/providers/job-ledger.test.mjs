import { test } from "node:test";
import assert from "node:assert/strict";
import { createJobLedger } from "./job-ledger.mjs";

test("a row goes to the head with the service's key, without a person where none is known, and a head that is down fails nothing", async () => {
  const sent = [];
  const logged = [];
  const ledger = createJobLedger({ token: () => "key", fetch: async (url, init) => (sent.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) }), { ok: true }), log: (event) => logged.push(event) });
  await ledger.record({ job: "memory", userId: null, providerId: "claude", providerKind: "subscription", model: "m", accountId: "a.json", usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 3 } });
  await ledger.record({ job: "memory", providerId: "claude", providerKind: "subscription", model: "m", usage: { inputTokens: 0, outputTokens: 0 } });
  assert.deepEqual(sent, [{ url: "http://127.0.0.1:3080/api/tenant/usage/jobs", auth: "Bearer key", body: { job: "memory", providerId: "claude", providerKind: "subscription", model: "m", accountId: "a.json", usage: { input: 5, output: 2, cacheRead: 3, cacheWrite: 0 } } }], "a call that used nothing leaves no row");

  const down = createJobLedger({ token: () => "key", fetch: async () => { throw new Error("refused"); }, log: (event) => logged.push(event) });
  await down.record({ job: "skills", providerId: "p", providerKind: "openai", model: "m", usage: { inputTokens: 1 } });
  assert.equal(logged.at(-1).job, "skills");
});
