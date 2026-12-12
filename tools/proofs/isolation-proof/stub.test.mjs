// LOR-816: the proof's two stand-ins are checked on their own before a 25-minute proof depends on them: the stub proxy answers what the relay and the Settings service ask of it, and the
// stub agent's events are read for what a real agent uses of its container.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountsOfCredentials, poolOfNote } from "../../../src/providers/subscription-proxy.mjs";
import { foldRunEvents } from "../../../src/agents/run-events.mjs";
import { STUB_AGENT, missingOf } from "./stub-agent-script.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stub-proxy-"));
const children = [];
after(() => { for (const c of children) c.kill("SIGTERM"); rmSync(dir, { recursive: true, force: true }); });

test("the stand-in proxy lists its accounts as the proxy does (with the pool's note), forwards a model call to the double with the account's prefix taken off, and records what it saw", async () => {
  const seenByDouble = [];
  const double = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { seenByDouble.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); res.writeHead(200, { "content-type": "application/json" }); res.end('{"choices":[{"message":{"content":"x"}}]}'); });
  });
  await new Promise((resolve) => double.listen(0, "127.0.0.1", resolve));
  const file = join(dir, "stub.json");
  writeFileSync(file, JSON.stringify({ port: 0, double: `http://127.0.0.1:${double.address().port}`, accounts: [{ name: "proof-chatgpt.json", service: "codex", email: "admin@example.test", uid: "u-1", holders: ["service:memory"] }] }));
  const child = spawn(process.execPath, [join(HERE, "stub-proxy.mjs"), file], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  // The stand-in listens on port 0 and says which port it got (LOR-966).
  const port = await new Promise((resolve) => child.stdout.once("data", (d) => resolve(Number(/127\.0\.0\.1:(\d+)/.exec(String(d))[1]))));
  try {
    const listed = await (await fetch(`http://127.0.0.1:${port}/v8/management/credentials`)).json();
    const [account] = accountsOfCredentials(listed);
    assert.equal(account.service, "codex");
    assert.equal(account.state, "ok");
    assert.deepEqual(poolOfNote(account.note).holders, ["service:memory"]);
    const answer = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer the-proxy-key", "content-type": "application/json" }, body: JSON.stringify({ model: `a${"0".repeat(24)}/gpt-5-mini`, messages: [] }) });
    assert.equal(answer.status, 200);
    assert.deepEqual(seenByDouble.map((c) => [c.url, c.body.model]), [["/v1/chat/completions", "gpt-5-mini"]]);
    const seen = await (await fetch(`http://127.0.0.1:${port}/__seen`)).json();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, `a${"0".repeat(24)}/gpt-5-mini`);
    assert.notEqual(seen[0].key, "the-proxy-key", "a digest, never the key");
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/other`, { method: "POST" })).status, 404);
  } finally {
    double.close();
    double.closeAllConnections();
  }
});

/** A tool call as the run's event log has it: the title comes with the first event, the answer with the last, and the fold makes one row of them. */
let seq = 0;
const tool = (title, text, status = "completed") => {
  const id = `t${++seq}`;
  return foldRunEvents([
    { seq: 1, at: "2026-11-03T10:00:00Z", type: "tool", id, title, toolKind: "other", status: "in_progress" },
    { seq: 2, at: "2026-11-03T10:00:01Z", type: "tool", id, status, content: [{ type: "text", text }] },
  ]).rows[0];
};

test("the stub agent's events are read for the three things a real agent uses of its container, and each missing one is named", () => {
  assert.equal(STUB_AGENT.scripts[0].filter((s) => s.mcp).map((s) => `${s.mcp.server}.${s.mcp.name}`).join(), "assistant.run_status");
  assert.equal(STUB_AGENT.scripts[0].filter((s) => s.recall).length, 1, "the recall goes the way omp's own memory backend asks the gate");
  const exec = `$ echo "agent address: run channel and memory gate are at the loopback of this container"; relay`;
  const good = [tool("mcp__assistant_run_status", '{"identifier":"TASK-7","state":"running"}'), tool("recall", "200 {}"), tool(exec, "exit 0\nrelay: 401\nbase=http://127.0.0.1:8335 token=set")];
  assert.deepEqual(missingOf(good, { identifier: "task-7", pooled: true }), []);
  assert.deepEqual(missingOf(good.slice(0, 2), { identifier: "task-7", pooled: false }), [], "without the pool there is no relay to meet");
  assert.match(missingOf(good.slice(1), { identifier: "task-7", pooled: false }).join(), /run's channel did not answer/);
  assert.match(missingOf([good[0], tool("recall", "401 unauthorized"), good[2]], { identifier: "task-7", pooled: true }).join(), /memory gate did not answer/);
  assert.match(missingOf([good[0], tool("recall", "boom", "failed"), good[2]], { identifier: "task-7", pooled: true }).join(), /memory gate did not answer/);
  assert.match(missingOf([good[0], good[1], tool(exec, "exit 0\nrelay: 000\nbase=unset token=unset")], { identifier: "task-7", pooled: true }).join(), /relay did not answer.*relay's loopback address and a token/s);
});
