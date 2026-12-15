// The workspace service's `/v1/` routes are chained, so adding one never takes another away.
import { test } from "node:test";
import assert from "node:assert/strict";
import { serveMcp } from "../skills/mcp-http.mjs";
import { chainHttp } from "./http-chain.mjs";

const route = (path, body) => (req, res) => {
  if (new URL(req.url, "http://x").pathname !== path) return false;
  res.writeHead(200).end(body);
  return true;
};

test("every handler of the chain answers its own path, the first match wins, and an unknown path falls through to the server's 404", async (t) => {
  const server = serveMcp({ port: 0, token: "bearer", serverName: "w", tools: [], call: async () => ({ text: "" }), http: chainHttp(route("/v1/save", "save"), route("/v1/file", "file"), route("/v1/save", "shadowed")) });
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const get = async (path, headers = { authorization: "Bearer bearer" }) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    return [res.status, await res.text()];
  };
  assert.deepEqual(await get("/v1/save"), [200, "save"]);
  assert.deepEqual(await get("/v1/file"), [200, "file"]);
  assert.equal((await get("/v1/nothing"))[0], 404);
  assert.equal((await get("/v1/file", {}))[0], 401, "the service's bearer is still the door of every route");
});

test("an empty chain answers nothing", async () => {
  assert.equal(await chainHttp()({}, {}), false);
});
