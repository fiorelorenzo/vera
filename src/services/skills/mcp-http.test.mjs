import assert from "node:assert/strict";
import { test } from "node:test";
import { createRpcHandler, serveMcp } from "./mcp-http.mjs";

/** A server with one slow tool; `ended` resolves with how each call ended. */
async function serve(t, { steps = 2, signed } = {}) {
  const ended = [];
  /** Resolves once `count` calls have ended. */
  const settled = async (count) => {
    while (ended.length < count) await new Promise((done) => setTimeout(done, 5));
    return ended;
  };
  let server;
  const address = await new Promise((resolve) => {
    server = serveMcp({
      port: 0,
      token: "k",
      serverName: "x",
      tools: [],
      signed,
      caller: (headers) => headers["x-who"] ?? null,
      call: async (_name, args, ctx) => {
        for (let step = 0; step < (args.steps ?? steps); step += 1) {
          ctx.progress?.(`step ${step}`);
          await new Promise((done) => setTimeout(done, 20));
          if (ctx.signal.aborted) {
            ended.push("aborted");
            return { text: "stopped" };
          }
        }
        ended.push("finished");
        return { text: "done" };
      },
      onListening: resolve,
    });
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;
  const post = (body, who = "ada") => fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer k", "x-who": who }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
  return { base, post, ended, settled };
}

const call = (id, args = {}, progressToken) => ({ id, method: "tools/call", params: { name: "slow", arguments: args, ...(progressToken === undefined ? {} : { _meta: { progressToken } }) } });
const events = (text) => text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));

test("no tool runs for somebody outside the installation, whether or not it reads who asks", async (t) => {
  let ran = 0;
  const rpc = createRpcHandler({ serverName: "s", tools: [], call: async () => ((ran += 1), { text: "done" }) });
  const call = async (identity) => (await rpc({ id: 1, method: "tools/call", params: { name: "anything" } }, { "x-vera-identity": identity })).body.result;
  assert.equal((await call("v3.claims.signature")).isError, true);
  assert.equal(ran, 0);
  assert.equal((await call("v2.claims.signature")).isError, false);
});

test("a call with a progress token is answered as a stream of its progress and then its result; without one, as JSON", async (t) => {
  const { post } = await serve(t);
  const streamed = await post(call(7, {}, 3));
  assert.equal(streamed.headers.get("content-type"), "text/event-stream");
  const sent = events(await streamed.text());
  assert.deepEqual(sent.slice(0, -1).map((each) => [each.method, each.params.progressToken, each.params.progress, each.params.message]), [
    ["notifications/progress", 3, 1, "step 0"],
    ["notifications/progress", 3, 2, "step 1"],
  ]);
  assert.deepEqual([sent.at(-1).id, sent.at(-1).result.content[0].text], [7, "done"]);
  const plain = await post(call(8));
  assert.equal(plain.headers.get("content-type"), "application/json");
  assert.equal((await plain.json()).result.content[0].text, "done");
});

test("a call is stopped by its own person's cancellation, or by the connection closing, and by nobody else's", async (t) => {
  const { post, base, ended, settled } = await serve(t, { steps: 100 });
  const running = post(call(1));
  await new Promise((done) => setTimeout(done, 30));
  assert.equal((await post({ method: "notifications/cancelled", params: { requestId: 1 } }, "bo")).status, 202);
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(ended, [], "the same request id of another person's client is another call");
  await post({ method: "notifications/cancelled", params: { requestId: 1 } });
  await (await running).text();
  assert.deepEqual(ended, ["aborted"]);

  const gone = new AbortController();
  const closed = fetch(`${base}/mcp`, { method: "POST", signal: gone.signal, headers: { authorization: "Bearer k" }, body: JSON.stringify({ jsonrpc: "2.0", ...call(2) }) }).catch(() => null);
  await new Promise((done) => setTimeout(done, 30));
  gone.abort();
  await closed;
  assert.deepEqual(await settled(2), ["aborted", "aborted"]);
});

test("a second call under the same id does not take the first one's place: the first can still be stopped", async (t) => {
  const { post, ended, settled } = await serve(t, { steps: 100 });
  const first = post(call(5));
  await new Promise((done) => setTimeout(done, 30));
  await (await post(call(5, { steps: 1 }))).text();
  assert.deepEqual(ended, ["finished"]);
  await post({ method: "notifications/cancelled", params: { requestId: 5 } });
  await (await first).text();
  assert.deepEqual(await settled(2), ["finished", "aborted"]);
});

test("a signed route answers without the bearer only what it takes; everything else still needs it", async (t) => {
  const { base } = await serve(t, {
    signed: (req, res) => {
      if (req.url !== "/v1/research/r") return false;
      res.writeHead(200).end("mine");
      return true;
    },
  });
  assert.equal(await (await fetch(`${base}/v1/research/r`)).text(), "mine");
  assert.equal((await fetch(`${base}/v1/research/other`)).status, 404);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
});
