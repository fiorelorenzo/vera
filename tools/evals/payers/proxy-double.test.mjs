import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startProxyDouble } from "./proxy-double.mjs";

// What the payer scenarios read their verdicts from: which account and model a call asked for, and what reached the model.
const seen = [];
let model;
let proxy;
let url;
let settingsPort;

before(async () => {
  model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  const modelUrl = `http://127.0.0.1:${model.address().port}`;
  // The model server stands in for Settings too: what matters is which requests reach it.
  const free = createServer();
  await new Promise((resolve) => free.listen(0, "127.0.0.1", resolve));
  settingsPort = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  proxy = await startProxyDouble({ port: 0, managementKey: "m".repeat(40), clientKey: "client", keyApiKey: "own", modelUrl, settings: { port: settingsPort, url: modelUrl } });
  url = `http://127.0.0.1:${proxy.port}`;
});
after(async () => {
  await proxy.close();
  await new Promise((resolve) => model.close(resolve));
});

const call = (path, key, body) => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
const calls = async () => (await fetch(`${url}/__double/calls`)).json();

test("a plan's call is recorded with its account and model, and reaches the model without the prefix", async () => {
  const res = await call("/v1/messages?beta=true", "client", { model: "a0123/claude-sonnet-5", messages: [{ role: "user", content: [{ type: "text", text: "the job's words" }] }] });
  assert.equal(res.status, 200);
  const [recorded] = (await calls()).slice(-1);
  assert.equal(recorded.account, "a0123");
  assert.equal(recorded.model, "claude-sonnet-5");
  assert.match(recorded.text, /the job's words/);
  assert.equal(seen.at(-1).path, "/v1/messages?beta=true");
  assert.equal(seen.at(-1).body.model, "claude-sonnet-5");
});

test("the API key's calls are told apart from the plans', and a plan's call with no account says so", async () => {
  await call("/key/v1/messages", "own", { model: "claude-haiku-4-5", messages: [] });
  await call("/v1/chat/completions", "client", { model: "gpt-5", messages: [] });
  assert.deepEqual((await calls()).slice(-2).map(({ account, model }) => [account, model]), [["key", "claude-haiku-4-5"], [null, "gpt-5"]]);
});

test("the head's key to the plans does not open the API key's address, and the other way round", async () => {
  const before = seen.length;
  assert.equal((await call("/key/v1/messages", "client", { model: "claude-haiku-4-5" })).status, 401);
  assert.equal((await call("/v1/messages", "own", { model: "a1/claude-sonnet-5" })).status, 401);
  assert.equal(seen.length, before);
});

test("a muted question of Settings gets no answer and is counted; the others still reach it", async () => {
  const control = (path) => fetch(`${url}/__double/settings/mute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
  const ask = (path) => fetch(`http://127.0.0.1:${settingsPort}${path}`, { headers: { connection: "close" } });
  await control("/v1/accounts/model");
  await assert.rejects(ask("/v1/accounts/model?job=titles"));
  assert.equal((await ask("/v1/accounts/models")).status, 200);
  assert.deepEqual(await (await fetch(`${url}/__double/settings/dropped`)).json(), { dropped: 1 });
  await control(null);
  assert.equal((await ask("/v1/accounts/model?job=titles")).status, 200);
});
