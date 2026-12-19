// The Maintenance tab's questions about rules and skills as the head reads and answers them: through the gate's own routes, with the skills service behind its client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { startGate } from "./gate.mjs";
import { findLibraryConflicts } from "./library-conflicts.mjs";
import { personActor } from "../skills/store.mjs";
import { BANK, NOW, PERSON, POSTS_MEMORY, REPORT_MEMORY, modelDouble, withWorld } from "./library-world.fixture.mjs";

const HEAD_KEY = "h".repeat(40);

/** A fake Hindsight that records the requests of the answer path. */
function startFake(seen) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        seen.push({ method: req.method, url: req.url, body: text === "" ? null : JSON.parse(text) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function withGate(env, run) {
  const seen = [];
  const fake = await startFake(seen);
  const gate = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: "real-hindsight-key-never-seen-by-callers", headKey: HEAD_KEY, now: () => NOW, conflicts: env.conflicts, library: env.library });
  const call = (path, { method = "GET", body } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = request({ host: "127.0.0.1", port: gate.port, path, method, headers: { authorization: `Bearer ${HEAD_KEY}`, ...(payload ? { "content-type": "application/json" } : {}) } }, (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
        });
      });
      req.on("error", reject);
      req.end(payload ?? undefined);
    });
  try {
    await run({ call, seen });
  } finally {
    await gate.close();
    await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  }
}

const seedQuestions = (env) => findLibraryConflicts({ callModel: modelDouble().callModel, facts: [POSTS_MEMORY, REPORT_MEMORY], store: env.conflicts, bank: BANK, library: env.library, now: () => NOW });

test("the questions list says what each is about, and the head answers 'update the skill' through the gate", async () => {
  await withWorld({}, async (env) => {
    await seedQuestions(env);
    await withGate(env, async ({ call, seen }) => {
      const listed = await call(`/conflicts/${BANK}`);
      assert.equal(listed.status, 200);
      assert.equal(listed.json.openCount, 2);
      const rule = listed.json.open.find((q) => q.kind === "rule");
      const skill = listed.json.open.find((q) => q.kind === "skill");
      assert.equal(rule.rule.target, "rules/rules.md");
      assert.match(rule.rule.after, /Tuesday and Thursday/);
      assert.equal(skill.skill.name, "weekly-harbour-report");
      assert.equal(skill.skill.scope, "library");
      assert.equal(skill.a.id, "m-report", "the memory is the first side, the passage of the skill the second");
      assert.match(skill.b.text, /Thursday morning/);

      assert.equal((await call(`/conflicts/${BANK}/${skill.id}/answer`, { method: "POST", body: { answer: { kind: "keep_a" }, by: "owner" } })).status, 400, "an answer this question does not take");
      const done = await call(`/conflicts/${BANK}/${skill.id}/answer`, { method: "POST", body: { answer: { kind: "update_skill" }, by: "owner" } });
      assert.equal(done.status, 200);
      assert.equal(done.json.openCount, 1);
      assert.match((await env.lib.get("weekly-harbour-report")).body, /every Friday afternoon/);
      assert.deepEqual(seen.filter((r) => r.method === "PATCH"), []);
      assert.equal((await call(`/conflicts/${BANK}/${skill.id}/answer`, { method: "POST", body: { answer: { kind: "update_skill" } } })).status, 409, "closed questions stay closed");
    });
  });
});

test("rejecting a rule's proposal from the tab invalidates the memory, which the tab then lists as settled with an undo", async () => {
  await withWorld({}, async (env) => {
    await seedQuestions(env);
    await withGate(env, async ({ call, seen }) => {
      const { json } = await call(`/conflicts/${BANK}`);
      const rule = json.open.find((q) => q.kind === "rule");
      assert.equal((await call(`/conflicts/${BANK}/${rule.id}/answer`, { method: "POST", body: { answer: { kind: "memory_wrong" }, by: "owner" } })).status, 200);
      assert.deepEqual(seen.filter((r) => r.method === "PATCH").map((r) => [r.url, r.body.state]), [["/v1/default/banks/" + BANK + "/memories/m-posts", "invalidated"]]);
      const after = await call(`/conflicts/${BANK}`);
      assert.equal(after.json.settledCount, 1);
      assert.equal(after.json.settled[0].source, "rule");
      assert.equal(after.json.settled[0].settled.side, "a");
      const undone = await call(`/conflicts/${BANK}/${rule.id}/undo`, { method: "POST", body: { by: "owner" } });
      assert.equal(undone.status, 200);
      assert.equal(seen.filter((r) => r.method === "PATCH").at(-1).body.state, "valid");
    });
  });
});

test("a refusal of the skills service is a 422, and an installation with no skills service answers 502", async () => {
  await withWorld({ rules: null }, async (env) => {
    await findLibraryConflicts({ callModel: modelDouble().callModel, facts: [REPORT_MEMORY], store: env.conflicts, bank: BANK, library: env.library, now: () => NOW });
    // The skill changed since the question was made: its excerpt is no longer there to replace.
    await env.lib.edit({ name: "weekly-harbour-report", oldText: "every Thursday morning before ten", newText: "every day before ten" }, personActor(PERSON), { why: "changed meanwhile" });
    await withGate(env, async ({ call }) => {
      const [question] = (await call(`/conflicts/${BANK}`)).json.open;
      const refused = await call(`/conflicts/${BANK}/${question.id}/answer`, { method: "POST", body: { answer: { kind: "update_skill" } } });
      assert.equal(refused.status, 422);
    });
    const seen = [];
    const fake = await startFake(seen);
    const gate = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: "real-hindsight-key-never-seen-by-callers", headKey: HEAD_KEY, now: () => NOW, conflicts: env.conflicts });
    try {
      const { status } = await new Promise((resolve, reject) => {
        const [id] = Object.keys(env.conflicts.read(BANK).records);
        const req = request({ host: "127.0.0.1", port: gate.port, path: `/conflicts/${BANK}/${id}/answer`, method: "POST", headers: { authorization: `Bearer ${HEAD_KEY}`, "content-type": "application/json" } }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode })); });
        req.on("error", reject);
        req.end(JSON.stringify({ answer: { kind: "update_skill" } }));
      });
      assert.equal(status, 502);
    } finally {
      await gate.close();
      await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
    }
  });
});

test("a question about a text newer than the memory says so and carries no rewrite; its answers are the memory is out of date, both hold, later", async () => {
  await withWorld({ writtenAt: "2026-12-19T10:00:00Z" }, async (env) => {
    await seedQuestions(env);
    await withGate(env, async ({ call, seen }) => {
      const { json } = await call(`/conflicts/${BANK}`);
      assert.ok(json.open.length === 2 && json.open.every((q) => q.sourceNewer === true));
      const skill = json.open.find((q) => q.kind === "skill");
      assert.equal(skill.skill.after, undefined);
      assert.equal(json.open.find((q) => q.kind === "rule").rule.after, undefined);
      assert.equal((await call(`/conflicts/${BANK}/${skill.id}/answer`, { method: "POST", body: { answer: { kind: "update_skill" } } })).status, 400);
      assert.equal((await call(`/conflicts/${BANK}/${skill.id}/answer`, { method: "POST", body: { answer: { kind: "memory_wrong" }, by: "owner" } })).status, 200);
      assert.equal(seen.filter((r) => r.method === "PATCH").length, 1);
    });
  });
});
