import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { serveCode } from "./http.mjs";

test("the code service answers its health check on the loopback and nothing else", async () => {
  const server = serveCode({ port: 0, status: () => ({}) });
  await once(server, "listening");
  try {
    const { address, port } = server.address();
    assert.equal(address, "127.0.0.1");
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.deepEqual([health.status, await health.json()], [200, { status: "ok" }]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  } finally {
    server.close();
  }
});

test("a run token is checked, counted and parked by whoever holds it, and any other is refused", async () => {
  const parked = [];
  const runs = {
    of: (token, model) => (token !== "vr_good" ? null : model === "spent" ? { spent: true } : { machine: "laptop" }),
    limit: (token, model, resetAt) => (token === "vr_good" ? parked.push([model, resetAt]) > 0 : null),
  };
  const server = serveCode({ port: 0, runs });
  await once(server, "listening");
  try {
    const post = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
    assert.deepEqual(await post("/run-token", { token: "vr_good" }), [200, { machine: "laptop" }]);
    assert.equal((await post("/run-token", { token: "vr_good", model: "spent" }))[0], 429);
    assert.equal((await post("/run-token", { token: "vr_spent" }))[0], 401);
    assert.equal((await post("/run-token", {}))[0], 400);
    assert.equal((await post("/run-token/limit", { token: "vr_good", model: "m", resetAt: 5 }))[0], 200);
    assert.equal((await post("/run-token/limit", { token: "vr_good", resetAt: 5 }))[0], 400);
    assert.equal((await post("/run-token/limit", { token: "vr_spent", model: "m", resetAt: 5 }))[0], 401);
    assert.deepEqual(parked, [["m", 5]]);
  } finally {
    server.close();
  }
});
