// The sync reads a server's tools from the head, and an empty answer is a server the head has not connected to, not a server with no tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesIn, toolReader } from "./head-tools.mjs";

const headers = { authorization: "Bearer x" };

/**
 * A head whose `GET /api/mcp/tools` lists `tools` for the server from the moment `reinitializes` of its `POST .../reinitialize` calls have succeeded.
 * `answers` is what each reinitialize says, in order (the last one repeats).
 */
function head({ server, tools, answers, listedAfter }) {
  const calls = [];
  let succeeded = 0;
  const fetchImpl = async (url, init = {}) => {
    const { pathname: path, search } = new URL(url);
    calls.push(`${init.method ?? "GET"} ${path}${search}`);
    if (path === "/api/mcp/tools") {
      const listed = succeeded >= listedAfter;
      return { ok: true, status: 200, json: async () => ({ servers: { [server]: { tools: listed ? tools.map((t) => ({ name: t, pluginKey: `${t}_mcp_${server}` })) : [] } } }) };
    }
    const answer = answers[Math.min(calls.filter((c) => c.startsWith("POST")).length - 1, answers.length - 1)];
    if (answer.success) succeeded += 1;
    return { ok: answer.status ? answer.status < 400 : true, status: answer.status ?? 200, json: async () => answer };
  };
  return { fetchImpl, calls };
}

const run = (server, h, over = {}) => {
  const sleeps = [];
  const lines = [];
  return toolReader({ base: "http://head.invalid", headers, fetchImpl: h.fetchImpl, sleep: async (ms) => sleeps.push(ms), log: (l) => lines.push(l), ...over })(server).then((names) => ({ names, sleeps, lines }), (error) => ({ error, sleeps, lines }));
};

test("a server the head already lists is read with one request and no reinitialize", async () => {
  const h = head({ server: "gws-a", tools: ["search_gmail_messages", "send_gmail_message"], answers: [{ success: true }], listedAfter: 0 });
  const { names, sleeps } = await run("gws-a", h);
  assert.deepEqual(names, ["search_gmail_messages", "send_gmail_message"]);
  assert.deepEqual(h.calls, ["GET /api/mcp/tools?fresh=1"]);
  assert.deepEqual(sleeps, []);
});

test("a server the head had not connected to is read right after the reinitialize that connected it, without a pause", async () => {
  const h = head({ server: "gws-a", tools: ["search_gmail_messages"], answers: [{ success: true, message: "reinitialized" }], listedAfter: 1 });
  const { names, sleeps } = await run("gws-a", h);
  assert.deepEqual(names, ["search_gmail_messages"]);
  assert.deepEqual(h.calls, ["GET /api/mcp/tools?fresh=1", "POST /api/mcp/gws-a/reinitialize", "GET /api/mcp/tools"]);
  assert.deepEqual(sleeps, [], "the head answered once it had connected: nothing to wait for");
});

test("a reinitialize the head could not do yet is retried after a pause that grows, and the server is read once it connects", async () => {
  const unreachable = { success: false, message: "MCP server 'gws-a' is still unreachable", failureReason: "unreachable" };
  const h = head({ server: "gws-a", tools: ["search_gmail_messages"], answers: [unreachable, { success: true }], listedAfter: 1 });
  const { names, sleeps } = await run("gws-a", h);
  assert.deepEqual(names, ["search_gmail_messages"]);
  assert.deepEqual(sleeps, [3000]);
  assert.equal(h.calls.filter((c) => c.startsWith("POST")).length, 2);
});

test("a server that stays empty stops the sync and says what the head last answered, instead of writing a set without its tools", async () => {
  const unreachable = { success: false, message: "MCP server 'gws-a' is still unreachable", failureReason: "unreachable" };
  const h = head({ server: "gws-a", tools: ["x"], answers: [unreachable], listedAfter: 99 });
  const { error, sleeps } = await run("gws-a", h);
  assert.match(error.message, /^gws-a exposes no tools after three attempts/);
  assert.match(error.message, /still unreachable/);
  assert.match(error.message, /silently strip the agent/);
  assert.deepEqual(sleeps, [3000, 6000]);
  assert.equal(h.calls.filter((c) => c.startsWith("POST")).length, 2, "two reinitializes between three looks");
});

test("a reinitialize the head refuses outright is waited out like one it could not do, and its status is what the error says", async () => {
  const h = head({ server: "gws-a", tools: ["x"], answers: [{ status: 403, error: "no" }], listedAfter: 99 });
  const { error } = await run("gws-a", h);
  assert.match(error.message, /answered 403/);
});

test("the head is asked once for every server it lists, and again only after a reinitialize", async () => {
  const h = head({ server: "gws-a", tools: ["search"], answers: [{ success: true }], listedAfter: 0 });
  const read = toolReader({ base: "http://head.invalid", headers, fetchImpl: h.fetchImpl, log: () => {} });
  await read("gws-a");
  await read("gws-a");
  assert.deepEqual(h.calls, ["GET /api/mcp/tools?fresh=1"]);
});

test("an answer that failed is not kept, and the next server asks the head again, fresh", async () => {
  const calls = [];
  const answers = [{ ok: false, status: 503, json: async () => ({}) }, { ok: true, status: 200, json: async () => ({ servers: { "gws-a": { tools: [{ name: "search" }] } } }) }];
  const fetchImpl = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    if (pathname !== "/api/mcp/tools") return { ok: false, status: 503, json: async () => ({}) };
    calls.push(`${init.method ?? "GET"} ${search}`);
    return answers[Math.min(calls.length - 1, 1)];
  };
  const read = toolReader({ base: "http://head.invalid", headers, fetchImpl, sleep: async () => {}, log: () => {} });
  assert.deepEqual(await read("gws-a"), ["search"]);
  assert.deepEqual(calls, ["GET ?fresh=1", "GET ?fresh=1"]);
});

test("a tool name is read without the server's suffix, whatever characters the server's name has", () => {
  const inventory = { servers: { "a.b+c": { tools: [{ name: "list_mcp_a.b+c" }, { pluginKey: "get_mcp_a.b+c" }, { name: "bare" }] } } };
  assert.deepEqual(namesIn(inventory, "a.b+c"), ["list", "get", "bare"]);
  assert.deepEqual(namesIn({ servers: {} }, "gone"), []);
});
