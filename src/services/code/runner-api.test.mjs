import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { serveCode } from "./http.mjs";
import { createRunnerApi } from "./runner-api.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const KEY = "head-key-".repeat(4);

async function setup(t, { pollMs = 60, projects } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-runners-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), owner: "ada@example.com", projects, questions, strings: chatStrings("en").code });
  const runners = createRunnerApi({ board: service.board, tools: service.tools, owner: "ada@example.com", pollMs, stepMs: 20 });
  const delegate = (id, person = "ada@example.com", project) => service.board.enqueue({ installation: "lin", delivery: id, person, project, card: { id, priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const ask = async (op, body, who = { runner: "u1/laptop", person: "ada@example.com" }) => (await runners.handle(op, { ...body, ...who }))[1];
  const report = { capacity: 2, canRun: true, freeMemoryMb: 4000, platform: "linux" };
  return { service, runners, delegate, ask, report, tracker };
}

test("a runner is given its own person's cards", async (t) => {
  const { delegate, ask, report } = await setup(t);
  delegate("adas", "Ada@example.com");
  delegate("bobs", "bob@example.com");
  delegate("more");
  const bob = { runner: "u2/laptop", person: "bob@example.com" };
  assert.equal((await ask("poll", { report }, bob)).claim.id, "bobs");
  assert.equal((await ask("poll", { report }, bob)).claim, null);
  assert.deepEqual([(await ask("poll", { report })).claim.id, (await ask("poll", { report })).claim.id].sort(), ["adas", "more"]);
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

test("a request for work its runner left open behind a proxy ends when the runner stops: no card, and it is not seen again", async (t) => {
  const { service, delegate, ask, report } = await setup(t, { pollMs: 5000 });
  const left = ask("poll", { report });
  await ask("stop", {});
  delegate("c");
  assert.deepEqual(await left, { claim: null });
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
  // Held long enough that the request is still open when its caller has left and a card arrives.
  const { service, runners, delegate, report } = await setup(t, { pollMs: 1000 });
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
  await new Promise((resolve) => setTimeout(resolve, 100));
  gone.abort();
  assert.equal(await left, "left");
  await new Promise((resolve) => setTimeout(resolve, 100));
  delegate("c");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(service.store.state.cards["lin:c"].state, "queued");
});

test("a state an earlier version wrote, with no runners and no reports, is served", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "code-old-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "board.json"), JSON.stringify({ version: 1, cards: {}, outbox: [], sent: {}, failures: [], trackers: {} }));
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, installations: [], trackers: new Map(), questions: createGateBroker({ dir: () => join(dir, "gates") }), strings: chatStrings("en").code });
  const runners = createRunnerApi({ board: service.board, tools: service.tools, pollMs: 0 });
  const who = { runner: "u1/laptop", person: "ada@example.com" };
  assert.deepEqual(await runners.handle("poll", { report: { capacity: 1, canRun: true }, ...who }), [200, { claim: null }]);
  assert.deepEqual(await runners.handle("stop", who), [200, {}]);
});

/** Two machines of one person, named as the head names them. */
const DESK = { runner: "u1/desk", person: "ada@example.com", name: "desk" };
const LAPTOP = { runner: "u1/laptop", person: "ada@example.com", name: "Laptop" };

test("of two machines asking, the card goes to the less loaded one, and one that stopped is not waited for", async (t) => {
  const { delegate, ask, report } = await setup(t);
  delegate("first");
  assert.equal((await ask("poll", { report }, LAPTOP)).claim.id, "first");
  assert.equal((await ask("poll", { report }, DESK)).claim, null);
  delegate("second");
  assert.equal((await ask("poll", { report }, LAPTOP)).claim, null, "desk, which has nothing, asked a moment ago");
  assert.equal((await ask("poll", { report }, DESK)).claim.id, "second");
  await ask("stop", {}, DESK);
  assert.equal((await ask("poll", { report }, LAPTOP)).claim.id, "second");
});

test("the project's order goes by the name the head gives a machine, not by what a runner says of itself", async (t) => {
  const { delegate, ask, report } = await setup(t, { projects: [{ id: "app", runners: ["laptop"] }] });
  assert.equal((await ask("poll", { report }, LAPTOP)).claim, null);
  delegate("c", undefined, "app");
  assert.equal((await ask("poll", { report: { ...report, name: "laptop" } }, DESK)).claim, null);
  assert.equal((await ask("poll", { report }, LAPTOP)).claim.id, "c");
});

test("a card that needs a browser waits for the machine that has one, while the other takes other work, and nothing is said of a card that waited only a moment", async (t) => {
  const { service, delegate, ask, report, tracker } = await setup(t, { projects: [{ id: "web", chrome: true }] });
  const plain = { ...report, browser: false, memoryMb: 8000, arch: "amd64" };
  delegate("page", undefined, "web");
  delegate("fix");
  assert.equal((await ask("poll", { report: plain }, DESK)).claim.id, "fix");
  assert.equal((await ask("poll", { report: plain }, DESK)).claim, null);
  await service.tick();
  const [desk] = service.status().runners;
  assert.deepEqual([desk.name, desk.browser, desk.memoryMb, desk.arch], ["desk", false, 8000, "amd64"]);
  assert.equal((await ask("poll", { report }, LAPTOP)).claim.id, "page");
  assert.equal(tracker.data.applied.length, 0, "nothing was said of a card that waited a moment");
});
