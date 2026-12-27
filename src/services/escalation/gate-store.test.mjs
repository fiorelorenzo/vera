import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { answerOf, schemaOfGate } from "../../shared/question.mjs";
import { createGateBroker, defaultGatesDir, AlreadyResolved, EXPIRED_RESOLUTION } from "./gate-store.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));

function fresh(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate-broker-"));
  const dir = join(root, "gates");
  const broker = createGateBroker({ dir: () => dir, ...opts });
  return { broker, dir, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("the broker has the methods its callers use", () => {
  const { broker, done } = fresh();
  for (const m of ["create", "list", "resolve"]) assert.equal(typeof broker[m], "function", m);
  done();
});

test("a created gate lists as pending, then resolves once with the option chosen", async () => {
  const { broker, done } = fresh();
  const made = await broker.create({ userId: "u-owner", runId: "task-4f2a1c", question: "Ship it?", options: ["ship", "hold"] });
  assert.match(made.gateId, /^gate-[0-9a-f-]{36}$/);
  assert.equal(made.runId, "task-4f2a1c");

  const pending = await broker.list({ status: "pending" });
  assert.equal(pending.gates.length, 1);
  assert.deepEqual(
    { ...pending.gates[0], createdAt: "t" },
    { id: made.gateId, runId: "task-4f2a1c", userId: "u-owner", kind: "gate", question: "Ship it?", options: ["ship", "hold"], createdAt: "t", status: "pending", resolution: null, resolvedAt: null },
  );

  await broker.resolve({ gateId: made.gateId, resolution: "hold" });
  assert.equal((await broker.list({ status: "pending" })).gates.length, 0);
  const [after] = (await broker.list({ gateId: made.gateId })).gates;
  assert.equal(after.status, "resolved");
  assert.equal(after.resolution, "hold");
  assert.match(after.resolvedAt, /^\d{4}-\d\d-\d\dT/);
  done();
});

test("the first answer wins: a second resolve throws AlreadyResolved and leaves the first intact", async () => {
  const { broker, done } = fresh();
  const { gateId } = await broker.create({ userId: "u-owner", question: "Q?", options: ["a", "b"], kind: "handoff" });
  await broker.resolve({ gateId, resolution: "a" });
  await assert.rejects(() => broker.resolve({ gateId, resolution: "b" }), (e) => e instanceof AlreadyResolved && e.code === "ALREADY_RESOLVED");
  assert.equal((await broker.list({ gateId })).gates[0].resolution, "a");
  done();
});

test("two processes racing to answer one gate: exactly one lands", async () => {
  const { broker, dir, done } = fresh();
  const { gateId } = await broker.create({ userId: "u-owner", question: "Q?", options: ["a", "b"] });
  const racer = (resolution) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", `
        import(${JSON.stringify(new URL("./gate-store.mjs", import.meta.url).href)}).then(async ({ createGateBroker }) => {
          const b = createGateBroker({ dir: () => ${JSON.stringify(dir)} });
          try { await b.resolve({ gateId: ${JSON.stringify(gateId)}, resolution: ${JSON.stringify(resolution)} }); console.log("won"); }
          catch (e) { console.log(e.code ?? e.message); }
        });
      `], { cwd: HERE });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", () => resolve(out.trim()));
    });
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => racer(`answer-${i}`)));
  assert.equal(results.filter((r) => r === "won").length, 1, results.join(","));
  assert.equal(results.filter((r) => r === "ALREADY_RESOLVED").length, 5, results.join(","));
  const [g] = (await broker.list({ gateId })).gates;
  assert.match(g.resolution, /^answer-\d$/);
  done();
});

test("a gate survives a restart: a new broker on the same directory sees it and can answer it", async () => {
  const { broker, dir, done } = fresh();
  const { gateId } = await broker.create({ userId: "u-owner", runId: "ENG-9", question: "Q?", options: ["x"] });
  const again = createGateBroker({ dir: () => dir });
  assert.equal((await again.list({ runId: "ENG-9", status: "pending" })).gates[0].id, gateId);
  await again.resolve({ gateId, resolution: "x" });
  assert.equal((await broker.list({ gateId })).gates[0].status, "resolved");
  done();
});

test("list filters by run, kind, status and id; a run-less gate has runId null", async () => {
  const { broker, done } = fresh();
  const a = await broker.create({ userId: "u-owner", runId: "run-a", question: "A?" });
  const b = await broker.create({ userId: "u-owner", runId: "run-b", question: "B?", kind: "handoff" });
  const c = await broker.create({ userId: "u-owner", question: "C?", kind: "password" });
  await broker.resolve({ gateId: a.gateId, resolution: "ok" });
  const ids = async (args) => (await broker.list(args)).gates.map((g) => g.id).sort();
  assert.deepEqual(await ids({ runId: "run-a" }), [a.gateId]);
  assert.deepEqual(await ids({ runId: "run-b", status: "pending" }), [b.gateId]);
  assert.deepEqual(await ids({ kind: "password" }), [c.gateId]);
  assert.deepEqual(await ids({ status: "pending" }), [b.gateId, c.gateId].sort());
  assert.deepEqual(await ids({ status: "resolved" }), [a.gateId]);
  assert.equal((await broker.list({ gateId: c.gateId })).gates[0].runId, null);
  done();
});

test("a malformed request is refused, never turned into a path", async () => {
  const { broker, done } = fresh();
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "" }), /needs a question/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", runId: "../x" }), /dispatch run identifier/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", kind: "elevate" }), /kind is one of/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", options: [1] }), /options are at most/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", options: Array.from({ length: 13 }, (_, i) => `o${i}`) }), /options are at most/);
  await assert.rejects(() => broker.resolve({ gateId: "../../etc/passwd", resolution: "x" }), /malformed gate id/);
  await assert.rejects(() => broker.list({ gateId: "gate-../x" }), /malformed gate id/);
  const { gateId } = await broker.create({ userId: "u-owner", question: "q" });
  await assert.rejects(() => broker.resolve({ gateId, resolution: "  " }), /not empty/);
  await assert.rejects(() => broker.resolve({ gateId: "gate-00000000-0000-0000-0000-000000000000", resolution: "x" }), /not found/);
  done();
});

test("a lease's question carries which key it is about, and no other gate carries any other form", async () => {
  const { broker, done } = fresh();
  const form = { lease: { secret: "team-ssh", scope: "host:prod.example.com", asker: "ENG-1" } };
  const { gateId } = await broker.create({ userId: "u-owner", question: "Allow it?", options: ["Allow once", "Deny"], kind: "gate", form });
  assert.deepEqual((await broker.list({ gateId })).gates[0].form, form);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", kind: "gate", form: { html: "<p>" } }), /only a plan or an ask gate carries a form/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", kind: "gate", form: { lease: {}, html: "x" } }), /only a plan or an ask gate carries a form/);
  await assert.rejects(() => broker.create({ userId: "u-owner", question: "q", kind: "password", form }), /only a plan or an ask gate carries a form/);
  done();
});

test("no write leaves a temp file behind, and the directory and files are private", async () => {
  const { broker, dir, done } = fresh();
  const { gateId } = await broker.create({ userId: "u-owner", question: "q", options: ["a"] });
  await broker.resolve({ gateId, resolution: "a" });
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, [`${gateId}.json`, `${gateId}.resolved.json`]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, names[0])).mode & 0o777, 0o600);
  done();
});

test("an unreadable gate file is skipped and named, and the rest of the listing still comes", async () => {
  const { broker, dir, done } = fresh();
  const { gateId } = await broker.create({ userId: "u-owner", question: "good" });
  const bad = "gate-11111111-1111-1111-1111-111111111111.json";
  writeFileSync(join(dir, bad), "{not json");
  const listed = await broker.list({});
  assert.deepEqual(listed.gates.map((g) => g.id), [gateId]);
  assert.deepEqual(listed.unreadable, [bad]);
  done();
});

test("a store that does not exist yet lists nothing", async () => {
  const { broker, done } = fresh();
  assert.deepEqual(await broker.list({ status: "pending" }), { gates: [], unreadable: [] });
  done();
});

test("prune answers a long-pending gate as expired, removes an old answered one, and sweeps a crashed writer's temp file", async () => {
  let clock = Date.parse("2026-10-01T00:00:00Z");
  const { broker, dir, done } = fresh({ now: () => clock });
  const stale = await broker.create({ userId: "u-owner", question: "nobody came" });
  const answered = await broker.create({ userId: "u-owner", question: "answered" });
  await broker.resolve({ gateId: answered.gateId, resolution: "ok" });
  const tmp = join(dir, `${stale.gateId}.json.tmp-1-deadbeef`);
  writeFileSync(tmp, "x");
  utimesSync(tmp, new Date(clock - 3_600_000), new Date(clock - 3_600_000));

  clock += 3 * 24 * 60 * 60 * 1000; // three days on
  assert.deepEqual(await broker.prune(), { removed: 0, expired: 1 });
  const [g] = (await broker.list({ gateId: stale.gateId })).gates;
  assert.equal(g.status, "resolved");
  assert.equal(g.resolution, EXPIRED_RESOLUTION);
  assert.equal(readdirSync(dir).some((n) => n.includes(".tmp-")), false);

  clock += 8 * 24 * 60 * 60 * 1000; // eleven days on: both were answered more than a week ago
  assert.deepEqual(await broker.prune(), { removed: 2, expired: 0 });
  assert.deepEqual(readdirSync(dir), []);
  done();
});

test("a silent gate is stored and listed as silent; one made without the flag is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-silent-"));
  try {
    const broker = createGateBroker({ dir: () => dir });
    const quiet = await broker.create({ userId: "u-owner", kind: "handoff", question: "Took the screen", silent: true });
    const loud = await broker.create({ userId: "u-owner", kind: "handoff", question: "Come and help" });
    const listed = (await broker.list({})).gates;
    assert.equal(listed.find((g) => g.id === quiet.gateId).silent, true);
    assert.equal("silent" in listed.find((g) => g.id === loud.gateId), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default store is the directory handoffs were written to before the move", async () => {
  const root = mkdtempSync(join(tmpdir(), "gate-default-"));
  const home = process.env.HOME;
  const override = process.env.ESCALATION_GATES_DIR;
  try {
    process.env.HOME = root;
    delete process.env.ESCALATION_GATES_DIR;
    const oldDir = join(root, ".local/state/agent-escalation/gates");
    assert.equal(defaultGatesDir(), oldDir);
    const { gateId } = await createGateBroker({ dir: () => oldDir }).create({ question: "Q?", options: ["a", "b"], userId: "u-owner" });
    const [seen] = (await createGateBroker().list({ gateId })).gates;
    assert.ok(seen);
    assert.equal(seen.status, "pending");
  } finally {
    process.env.HOME = home;
    if (override !== undefined) process.env.ESCALATION_GATES_DIR = override;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a gate written before the schema, answered or not, reads as the same record", async () => {
  const { broker, dir, done } = fresh();
  mkdirSync(dir, { recursive: true });
  const id = (n) => `gate-00000000-0000-4000-8000-00000000000${n}`;
  const old = (n) => JSON.stringify({ id: id(n), runId: null, kind: "gate", question: "Ship?", options: ["ship", "hold"], createdAt: "2026-12-01T00:00:00.000Z" });
  writeFileSync(join(dir, `${id(1)}.json`), old(1));
  writeFileSync(join(dir, `${id(2)}.json`), old(2));
  writeFileSync(join(dir, `${id(2)}.resolved.json`), JSON.stringify({ resolution: "hold", resolvedAt: "2026-12-01T00:01:00.000Z" }));
  const [open, closed] = (await broker.list({})).gates;
  assert.deepEqual(schemaOfGate(open).properties.answer.enum, ["ship", "hold"]);
  assert.equal(answerOf(open), null);
  assert.deepEqual(answerOf(closed), { action: "accept", content: { answer: "hold" } });
  await broker.resolve({ gateId: id(1), resolution: "ship", answer: { action: "accept", content: { answer: "ship" } } });
  const [now] = (await broker.list({ gateId: id(1) })).gates;
  assert.equal(now.resolution, "ship", "a worker still reads the plain string");
  assert.deepEqual(now.answer, { action: "accept", content: { answer: "ship" } });
  done();
});
