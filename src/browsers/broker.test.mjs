import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { brokerHolds, brokerMadeProfiles, brokerMadeUrl } from "./broker.mjs";
import { createBroker, createBrokerHandler } from "../services/browser-broker/profile-broker.mjs";

test("the made-profiles address is on the broker the services already name for /ensure", () => {
  assert.equal(brokerMadeUrl({}), "http://127.0.0.1:8322/made");
  assert.equal(brokerMadeUrl({ BROWSER_BROKER_URL: "http://127.0.0.1:9000/ensure" }), "http://127.0.0.1:9000/made");
});

test("the client reads what the broker serves, and says what failed when it cannot", async () => {
  const made = [{ name: "shop", port: 19610, purpose: "orders" }];
  let failing = false;
  const broker = createBroker({ browserProfiles: { list: async () => ({ profiles: [] }), up: async () => ({}) }, stop: async () => {}, isPinned: () => ({ pinned: false }), made: async () => {
    if (failing) throw new Error("the guard refused");
    return made;
  } });
  const server = createServer(createBrokerHandler(broker, () => {}));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/made`;
  try {
    assert.deepEqual(await brokerMadeProfiles({ url })(), made);
    failing = true;
    await assert.rejects(brokerMadeProfiles({ url })(), /answered 502/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  await assert.rejects(brokerMadeProfiles({ url, timeoutMs: 500 })(), /no answer from/);
  await assert.rejects(brokerMadeProfiles({ url, fetchImpl: async () => ({ ok: true, json: async () => ({ nope: 1 }) }) })(), /no list of profiles/);
});

test("the hold client reaches the broker's two routes with the key, and a broker that cannot be reached is logged, never thrown", async () => {
  const seen = [];
  const lines = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, JSON.parse(init.body), init.headers["x-test-key"]]);
    return { ok: true };
  };
  const holds = brokerHolds({ baseUrl: "http://127.0.0.1:8322/ensure", fetchImpl, headers: () => ({ "x-test-key": "k" }), log: (l) => lines.push(l) });
  await holds.hold({ profile: "acme", key: "toolu_1", kind: "approval", ttlMs: 1000 });
  await holds.release({ profile: "acme", key: "toolu_1" });
  assert.deepEqual(seen.map((s) => [s[0], s[2]]), [["http://127.0.0.1:8322/hold", "k"], ["http://127.0.0.1:8322/release", "k"]]);
  const down = brokerHolds({ baseUrl: "http://127.0.0.1:8322/ensure", fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, log: (l) => lines.push(l) });
  await down.hold({ profile: "acme", key: "k", kind: "approval", ttlMs: 1000 });
  assert.match(lines.join("\n"), /not reached: ECONNREFUSED/);
});
