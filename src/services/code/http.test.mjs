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
