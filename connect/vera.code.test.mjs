import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { platform } from "node:os";
import { join } from "node:path";
import { codeDisable, codeEnable, loadConfig, main, runRunner } from "./vera.mjs";
import { KEY, makeRun, makeTestContext, put, tempHome } from "./testkit.mjs";

/** A head that answers the runner's relay: `answers` by operation, `requests` as they came. */
async function fakeHead() {
  const state = { requests: [], answers: {}, claims: [] };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const op = req.url.replace("/api/machines/remote/code/", "");
      const body = JSON.parse(Buffer.concat(chunks).toString() || "null");
      state.requests.push({ op, body, authorization: req.headers.authorization });
      const answer = state.answers[op] ?? (op === "poll" ? { status: 200, body: { claim: state.claims.shift() ?? null } } : { status: 200, body: {} });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { state, origin: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) };
}

async function setup(t) {
  const head = await fakeHead();
  const { home, bin, cleanup } = tempHome();
  t.after(() => {
    head.close();
    cleanup();
  });
  const calls = [];
  const out = [];
  const err = [];
  const ctx = makeTestContext({ home, bin, run: makeRun(null, calls), out, err });
  put(ctx.home, ".config/vera/machine.json", JSON.stringify({ origin: head.origin, key: KEY, machineId: "desk" }));
  const ops = () => head.state.requests.map((request) => request.op);
  return { head, ctx, calls, out, err, ops };
}

const until = async (what) => {
  for (let i = 0; i < 500 && !what(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(what());
};

test("a runner is installed only where the head's switch is on, and removed whole", { skip: platform() !== "linux" && platform() !== "darwin" }, async (t) => {
  const { head, ctx, calls, ops } = await setup(t);
  const unit = platform() === "darwin" ? "Library/LaunchAgents/io.vera.code.plist" : ".config/systemd/user/vera-code.service";
  head.state.answers.check = { status: 403, body: { code: "NOT_RECEIVED", needs: "code" } };
  await assert.rejects(codeEnable(ctx), /Switch "Code runner" on/);
  assert.equal(existsSync(join(ctx.home, unit)), false);
  assert.equal(loadConfig(ctx).code, undefined);

  delete head.state.answers.check;
  await assert.rejects(codeEnable(ctx, { capacity: "0" }), /1 to 16/);
  await codeEnable(ctx, { capacity: "3" });
  assert.match(readFileSync(join(ctx.home, unit), "utf8"), /code(<\/string><string>| )run/);
  assert.deepEqual(loadConfig(ctx).code, { capacity: 3 });
  assert.equal(await main(["code", "status"], ctx), 0);
  await codeEnable(ctx, { capacity: "3" });
  assert.equal(ops().includes("stop"), false, "enabling again takes nothing back from a running runner");
  await codeDisable(ctx);
  assert.equal(existsSync(join(ctx.home, unit)), false);
  assert.equal(loadConfig(ctx).code, undefined);
  assert.equal(ops().at(-1), "forget");
  assert.ok(calls.some((call) => JSON.stringify(call).includes(platform() === "darwin" ? "bootout" : "disable")), "the service is stopped");
});

test("a runner reports itself, takes a queued card, keeps its claim and gives it back when it stops", async (t) => {
  const { head, ctx, ops } = await setup(t);
  await codeEnable(ctx, { capacity: "2" });
  head.state.claims.push({ key: "lin:c1", id: "c1", epoch: 1, token: "vr_old" });
  head.state.answers.heartbeat = { status: 200, body: { token: "vr_new" } };
  const stop = new AbortController();
  let held;
  const running = runRunner(ctx, {
    signal: stop.signal,
    heartbeatMs: 20,
    execute: async (claim, api, signal) => {
      held = claim;
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      await api("give-back");
    },
  });
  await until(() => held?.token === "vr_new");
  const { report } = head.state.requests.find((request) => request.op === "poll").body;
  assert.equal(report.capacity, 2);
  assert.ok(report.freeMemoryMb > 0);
  assert.ok(head.state.requests.every((request) => request.authorization === `Bearer ${KEY}`));
  stop.abort();
  await running;
  assert.ok(ops().includes("give-back"));
  assert.equal(ops().at(-1), "stop");
});

test("a card that is no longer the runner's is dropped, and a runner with nothing to run it says so and takes none", async (t) => {
  const { head, ctx, ops } = await setup(t);
  await codeEnable(ctx);
  head.state.claims.push({ key: "lin:c1", id: "c1", epoch: 1 });
  head.state.answers.heartbeat = { status: 409, body: {} };
  for (const status of [409, 403, 401]) {
    head.state.claims.push({ key: "lin:c1", id: "c1", epoch: 1 });
    head.state.answers.heartbeat = { status, body: {} };
    const stop = new AbortController();
    let dropped = false;
    const running = runRunner(ctx, { signal: stop.signal, heartbeatMs: 20, execute: async (_claim, _api, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve((dropped = true)))) });
    await until(() => dropped);
    stop.abort();
    await running;
  }

  head.state.requests.length = 0;
  const idle = new AbortController();
  const shipped = runRunner(ctx, { signal: idle.signal });
  await until(() => ops().includes("poll"));
  const { report } = head.state.requests[0].body;
  assert.deepEqual([report.canRun, /nothing that runs a card/.test(report.reason)], [false, true]);
  idle.abort();
  await shipped;
});
