import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { serveCode } from "./http.mjs";
import { createRunnerApi } from "./runner-api.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const KEY = "head-key-".repeat(4);

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "code-runners-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const service = createCodeService({ stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), owner: "ada@example.com", questions, strings: chatStrings("en").code });
  const runners = createRunnerApi({ board: service.board, tools: service.tools, owner: "ada@example.com", pollMs: 60, stepMs: 20 });
  const delegate = (id, person) => service.board.enqueue({ installation: "lin", delivery: id, person, card: { id, priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const ask = async (op, body, who = { runner: "u1/laptop", person: "ada@example.com" }) => (await runners.handle(op, { ...body, ...who }))[1];
  const report = { capacity: 2, canRun: true, freeMemoryMb: 4000, platform: "linux" };
  return { service, runners, delegate, ask, report, tracker };
}

test("a runner is given its own person's cards, a card with no person being the owner's", async (t) => {
  const { delegate, ask, report } = await setup(t);
  delegate("adas", "Ada@example.com");
  delegate("bobs", "bob@example.com");
  delegate("nobodys");
  const bob = { runner: "u2/laptop", person: "bob@example.com" };
  assert.equal((await ask("poll", { report }, bob)).claim.id, "bobs");
  assert.equal((await ask("poll", { report }, bob)).claim, null);
  assert.deepEqual([(await ask("poll", { report })).claim.id, (await ask("poll", { report })).claim.id].sort(), ["adas", "nobodys"]);
});

test("a runner that cannot run is seen with what it says and given nothing", async (t) => {
  const { service, delegate, ask, report } = await setup(t);
  delegate("c");
  assert.equal((await ask("poll", { report: { ...report, canRun: false, reason: "no container engine" } })).claim, null);
  const [runner] = service.status().runners;
  assert.deepEqual([runner.id, runner.online, runner.capacity, runner.canRun, runner.reason, runner.freeMemoryMb], ["u1/laptop", true, 2, false, "no container engine", 4000]);
});

test("a queued card is taken and given back when its runner stops, which is then not missed", async (t) => {
  const { service, delegate, ask, report } = await setup(t);
  delegate("c");
  const { claim } = await ask("poll", { report });
  assert.equal(service.board.holds(claim).state, "claimed");
  assert.deepEqual(await ask("heartbeat", { claim }), {});
  await ask("stop", {});
  assert.equal(service.board.holds(claim), null);
  assert.equal(service.store.state.cards["lin:c"].state, "queued");
  assert.deepEqual(service.status().runners, []);
});

test("no body chooses the runner: another machine cannot touch a claim, and a lost token is asked for again", async (t) => {
  const { service, runners, delegate, ask, report } = await setup(t);
  delegate("c");
  const { claim } = await ask("poll", { report });
  const other = { runner: "u2/desktop", person: "bob@example.com" };
  for (const op of ["heartbeat", "token", "give-back", "await", "heard", "failed", "configured"]) {
    const [status] = await runners.handle(op, { claim: { ...claim, runner: "u1/laptop" }, model: "m", ...other });
    assert.equal(status, 409, op);
  }
  assert.equal((await ask("tool", { claim, tool: "card" }, other)).ok, false);
  const { token } = await ask("token", { claim });
  assert.equal(service.runs.of(claim.token), null);
  assert.equal(service.runs.of(token).machine, "laptop");
  assert.deepEqual(await ask("configured", { claim, model: "claude/sonnet" }), {});
});

test("a run that fails for good says why on its card and is not queued again", async (t) => {
  const { service, delegate, ask, report, tracker } = await setup(t);
  delegate("c");
  const { claim } = await ask("poll", { report });
  await ask("failed", { claim, reason: "time-limit" });
  await service.tick();
  assert.equal(tracker.data.applied[0].body, "The run could not finish this card: time-limit.");
  assert.equal((await ask("poll", { report })).claim, null);
});

test("the routes of a runner take the head's key and nothing else, and a caller that left is given no card", async (t) => {
  const { service, runners, delegate, report } = await setup(t);
  const server = serveCode({ port: 0, status: service.status, runs: service.runs, runners, key: () => KEY });
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/runner/poll`;
  const body = JSON.stringify({ runner: "u1/laptop", person: "ada@example.com", report });
  const call = (authorization, options = {}) => fetch(url, { method: "POST", headers: authorization ? { authorization } : {}, body, ...options });
  assert.equal((await call()).status, 401);
  assert.equal((await call("Bearer wrong")).status, 401);
  assert.deepEqual(await (await call(`Bearer ${KEY}`)).json(), { claim: null });
  const gone = new AbortController();
  const left = call(`Bearer ${KEY}`, { signal: gone.signal }).catch(() => "left");
  await new Promise((resolve) => setTimeout(resolve, 20));
  gone.abort();
  assert.equal(await left, "left");
  await new Promise((resolve) => setTimeout(resolve, 20));
  delegate("c");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(service.store.state.cards["lin:c"].state, "queued");
});
