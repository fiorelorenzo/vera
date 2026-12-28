import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { platform } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { codeDisable, codeEnable, holdRunner, loadConfig, main, removeRunContainers, runRunner, runnerCode } from "./vera.mjs";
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
  assert.deepEqual(loadConfig(ctx).code, { ceiling: 3 });
  assert.equal(await main(["code", "status"], ctx), 0);
  await codeEnable(ctx, { capacity: "3" });
  assert.equal(ops().includes("stop"), false, "enabling again takes nothing back from a running runner");
  await codeDisable(ctx);
  assert.equal(existsSync(join(ctx.home, unit)), false);
  assert.equal(loadConfig(ctx).code, undefined);
  assert.equal(ops().at(-1), "forget");
  assert.ok(calls.some((call) => JSON.stringify(call).includes(platform() === "darwin" ? "bootout" : "disable")), "the service is stopped");
});

test("a second runner of a machine is told one is running, and one left by a runner that is gone is taken over", { timeout: 20_000 }, async (t) => {
  const { ctx, err, calls, ops } = await setup(t);
  const lock = ".local/share/vera/code.lock";
  put(ctx.home, lock, `${process.ppid} ${Date.now()}`);
  assert.equal(await main(["code", "run"], ctx), 1);
  assert.match(err.join("\n"), /already running/);
  assert.deepEqual([calls.length, ops()], [0, []], "nothing of the running one is touched");
  for (const left of [`999999999 ${Date.now()}`, `${process.ppid} ${Date.now() - 3600_000}`, `${process.pid} ${Date.now()}`]) {
    put(ctx.home, lock, left);
    const release = holdRunner(ctx);
    assert.ok(release, left);
    release();
    assert.equal(existsSync(join(ctx.home, lock)), false);
  }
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

test("a runner with no number of its own says it follows Settings, as one enabled before there was a choice does", async (t) => {
  const { head, ctx, ops } = await setup(t);
  const said = async () => {
    head.state.requests.length = 0;
    const stop = new AbortController();
    const running = runRunner(ctx, { signal: stop.signal, execute: async () => {} });
    await until(() => ops().includes("poll"));
    stop.abort();
    await running;
    const { report } = head.state.requests.find((request) => request.op === "poll").body;
    return [report.capacity, report.followsSettings ?? false];
  };
  await codeEnable(ctx);
  assert.deepEqual(await said(), [1, true]);
  const config = loadConfig(ctx);
  for (const [code, report] of [[{ capacity: 1 }, [1, true]], [{ capacity: 2 }, [2, false]], [{ ceiling: 1 }, [1, false]]]) {
    put(ctx.home, ".config/vera/machine.json", JSON.stringify({ ...config, code }));
    assert.deepEqual(await said(), report);
  }
});

test("a runner says what its engine has, what the machine leaves out, and removes only its own runs' containers", async (t) => {
  const { head, ctx, calls, out, ops } = await setup(t);
  const run = ctx.run;
  // As podman answers, under whatever name it is run.
  ctx.run = (cmd, args, options) => (args[0] === "info" ? { status: 0, stdout: JSON.stringify({ host: { memTotal: 8 * 1024 ** 3, arch: "arm64" } }), stderr: "" } : run(cmd, args, options));
  await codeEnable(ctx, { capacity: "1", browser: false, nested: false });
  assert.match(out.join("\n"), /none that needs a browser or containers inside a run/);
  const stop = new AbortController();
  const running = runRunner(ctx, { signal: stop.signal, execute: async () => {} });
  await until(() => ops().includes("poll"));
  stop.abort();
  await running;
  const { report } = head.state.requests.find((request) => request.op === "poll").body;
  assert.deepEqual([report.canRun, report.memoryMb, report.arch, report.browser, report.nested], [true, 8192, "arm64", false, false]);
  await removeRunContainers({ ...ctx, spawn: (cmd, args) => (calls.push([cmd, ...args]), spawn(process.execPath, ["-e", ""])) }, "docker");
  assert.ok(calls.at(-1).includes(`label=vera.owner=${join(ctx.paths.clientHome, "code")}`), calls.at(-1));
});

test("a runner whose engine does not answer takes no card and says so", async (t) => {
  const { head, ctx, ops } = await setup(t);
  const run = ctx.run;
  await codeEnable(ctx);
  ctx.run = (cmd, args, options) => (args[0] === "info" ? { status: 0, stdout: JSON.stringify({ MemTotal: 0, ServerErrors: ["Cannot connect to the Docker daemon"] }), stderr: "" } : run(cmd, args, options));
  const stop = new AbortController();
  const running = runRunner(ctx, { signal: stop.signal, execute: async () => {} });
  await until(() => ops().includes("poll"));
  stop.abort();
  await running;
  const { report } = head.state.requests.find((request) => request.op === "poll").body;
  assert.deepEqual([report.canRun, report.reason], [false, "docker does not answer"]);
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

/**
 * A double of the engine. `images.json` says which id each reference names here and in the registry; `cp` writes a runner that says which image it
 * came out of.
 */
function fakeEngine(ctx, images) {
  const log = join(ctx.home, "engine.log");
  const state = join(ctx.home, "images.json");
  const engine = join(ctx.home, "engine");
  writeFileSync(state, JSON.stringify(images));
  writeFileSync(engine, `#!${process.execPath}
const fs = require("node:fs"); const args = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const images = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
if (args[0] === "image") { const id = images.here[args.at(-1)]; if (!id) process.exit(1); console.log(id); }
if (args[0] === "pull") { const id = images.registry[args[1]]; if (!id) process.exit(1); images.here[args[1]] = id; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(images)); }
if (args[0] === "create") console.log(args[1]);
if (args[0] === "cp") { fs.mkdirSync(args[2]); fs.writeFileSync(args[2] + "/executor.mjs", "export const from = '" + args[1].split(":/")[0] + "';\\n"); }
`);
  chmodSync(engine, 0o755);
  return { engine, move: (next) => writeFileSync(state, JSON.stringify(next)), asked: () => readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" ")[0]) };
}
const fromOf = async (code) => (await import(pathToFileURL(join(code.dir, "executor.mjs")).href)).from;

test("the runner is taken out of the run image once, the image pulled when it is not here", async (t) => {
  const { ctx } = await setup(t);
  const { engine, asked } = fakeEngine(ctx, { here: {}, registry: { "r/vera-runner@sha256:1": "aaa" } });
  const first = await runnerCode(ctx, engine, "r/vera-runner@sha256:1");
  assert.equal((await runnerCode(ctx, engine, "r/vera-runner@sha256:1")).dir, first.dir);
  assert.deepEqual(asked(), ["image", "pull", "image", "create", "cp", "rm", "image"]);
});

test("a tag that moved runs the new image's code at the next card, and the old copy goes once no run uses it", async (t) => {
  const { ctx } = await setup(t);
  const tag = "r/vera-runner:latest";
  const { engine, move } = fakeEngine(ctx, { here: {}, registry: { [tag]: "aaa" } });
  const running = await runnerCode(ctx, engine, tag);
  move({ here: { [tag]: "aaa" }, registry: { [tag]: "bbb" } });
  const next = await runnerCode(ctx, engine, tag);
  assert.deepEqual([next.id, await fromOf(next)], ["bbb", "bbb"]);
  assert.ok(existsSync(running.dir), "a run still works with it");
  running.release();
  (await runnerCode(ctx, engine, tag)).release();
  assert.equal(existsSync(running.dir), false);
  // With no registry to ask, what is here serves.
  move({ here: { [tag]: "bbb" }, registry: {} });
  assert.equal((await runnerCode(ctx, engine, tag)).dir, next.dir);
});

test("an ended key stops the runner asking, and it says so once", async (t) => {
  const { head, ctx, err, ops } = await setup(t);
  await codeEnable(ctx);
  const message = "This machine's key ended after 90 days without use: pair the machine again, from Connections, Machines in Vera.";
  head.state.answers.poll = { status: 410, body: { code: "MACHINE_KEY_ENDED", message } };
  head.state.requests.length = 0;
  err.length = 0;
  const stop = new AbortController();
  const running = runRunner(ctx, { signal: stop.signal, retryMs: 2, refusedMs: 2, execute: async () => {} });
  await until(() => err.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop.abort();
  await running;
  assert.deepEqual([ops(), err], [["poll"], [`vera: ${message}`]]);
});

test("a card whose run keeps breaking is given back, then failed with what broke it", async (t) => {
  const { head, ctx, ops } = await setup(t);
  await codeEnable(ctx);
  for (let i = 0; i < 5; i += 1) head.state.claims.push({ key: "lin:c1", id: "c1", epoch: i + 1 });
  const stop = new AbortController();
  const running = runRunner(ctx, {
    signal: stop.signal,
    retryMs: 2,
    execute: async () => {
      throw new Error("no such image");
    },
  });
  await until(() => ops().includes("failed"));
  stop.abort();
  await running;
  assert.equal(ops().filter((op) => op === "give-back").length, 4);
  assert.equal(head.state.requests.find((request) => request.op === "failed").body.reason, "no such image");
});

test("the same card again waits for the run that had it, and a run that hears nothing for a lease is ended", async (t) => {
  const { head, ctx } = await setup(t);
  await codeEnable(ctx, { capacity: "2" });
  const log = [];
  const stop = new AbortController();
  const running = runRunner(ctx, {
    signal: stop.signal,
    heartbeatMs: 20,
    execute: async (claim, _api, signal) => {
      log.push(`start ${claim.epoch}`);
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      await new Promise((resolve) => setTimeout(resolve, 30));
      log.push(`end ${claim.epoch}`);
    },
  });
  head.state.claims.push({ key: "lin:c1", id: "c1", epoch: 1 });
  await until(() => log.includes("start 1"));
  head.state.claims.push({ key: "lin:c1", id: "c1", epoch: 2 });
  await until(() => log.includes("start 2"));
  assert.deepEqual(log, ["start 1", "end 1", "start 2"]);

  head.state.answers.heartbeat = { status: 502, body: {} };
  head.state.claims.push({ key: "lin:c2", id: "c2", epoch: 3, leaseMs: 60 });
  await until(() => log.includes("end 3"));
  assert.ok(!log.includes("end 2"), "a run whose lease has not passed goes on");
  stop.abort();
  await running;
});
