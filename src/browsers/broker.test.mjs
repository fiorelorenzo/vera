import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { brokerMadeProfiles, brokerMadeUrl } from "./broker.mjs";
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
