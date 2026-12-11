// LOR-514: the decision log's own guarantees: no argument value reaches disk, the file is 0600,
// rotation by size keeps the newest rows readable, and a row that cannot be written throws.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDecisionLog, readLast, argsFingerprint, describeTarget } from "./decision-log.mjs";

function dir(t) {
  const d = mkdtempSync(join(tmpdir(), "decision-log-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test("a row carries the hash and length of the arguments, never a value", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "d.jsonl") });
  const secret = "hunter2-correct-horse";
  log.append({ tool: "fill", verdict: "gated", args: { uid: "1_2", value: secret, url: `https://x.test/pay?token=${secret}#frag` }, pages: [{ url: `https://x.test/a?k=${secret}` }] });
  const raw = readFileSync(log.file, "utf8");
  assert.ok(!raw.includes(secret), "an argument value or a query string reached the log");
  const [row] = readLast(log.file, 1);
  assert.equal(row.target.url, "https://x.test/pay");
  assert.deepEqual(row.target.hosts, ["x.test"]);
  assert.match(row.argsHash, /^[0-9a-f]{16}$/);
  assert.ok(row.argsLen > 0);
  assert.notEqual(argsFingerprint({ a: 1 }).argsHash, argsFingerprint({ a: 2 }).argsHash);
});

test("the file is 0600 and rows append rather than replace", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "sub/d.jsonl") });
  log.append({ tool: "click", verdict: "allowed", initiator: "person" });
  log.append({ tool: "click", verdict: "refused", initiator: "worker" });
  assert.equal(statSync(log.file).mode & 0o777, 0o600);
  assert.deepEqual(readLast(log.file, 10).map((r) => r.verdict), ["allowed", "refused"]);
});

test("an unknown verdict or outcome throws instead of writing a row nobody can query", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "d.jsonl") });
  assert.throws(() => log.append({ tool: "x", verdict: "maybe" }), /unknown verdict/);
  assert.throws(() => log.append({ tool: "x", verdict: "allowed", outcome: "meh" }), /unknown outcome/);
  assert.equal(existsSync(log.file), false);
});

test("rotation by size keeps the newest rows readable and drops nothing mid-row", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "d.jsonl"), maxBytes: 600, keep: 3 });
  for (let i = 0; i < 12; i++) log.append({ tool: `t${i}`, verdict: "allowed" });
  assert.ok(existsSync(`${log.file}.1`), "the log never rotated");
  const tools = readLast(log.file, 100).map((r) => r.tool);
  assert.equal(tools.at(-1), "t11");
  assert.deepEqual(tools, [...tools].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), "rows out of order across segments");
  assert.ok(statSync(log.file).size < 1500, "the live file kept growing past its cap");
});

test("describeTarget survives an unparseable URL and an empty call", () => {
  assert.deepEqual(describeTarget({ args: { url: "not a url" }, pages: [{ url: "about:blank" }] }), { url: null, uid: null, hosts: [] });
  assert.deepEqual(describeTarget(), { url: null, uid: null, hosts: [] });
});

test("the tail CLI lists the last rows, filtered by initiator", (t) => {
  const file = join(dir(t), "d.jsonl");
  const log = createDecisionLog({ file });
  log.append({ tool: "click", verdict: "allowed", initiator: "worker", runId: "run-9" });
  log.append({ tool: "fill", verdict: "approved", initiator: "person" });
  const cli = fileURLToPath(new URL("./decision-log.mjs", import.meta.url));
  const env = { ...process.env, BROWSER_DECISION_LOG: file };
  const all = execFileSync(process.execPath, [cli, "tail", "5"], { env, encoding: "utf8" }).trim().split("\n");
  assert.equal(all.length, 2);
  assert.match(all[0], /worker\s+allowed click .*run=run-9/);
  assert.match(all[1], /person\s+approved fill/);
  const only = execFileSync(process.execPath, [cli, "tail", "--initiator", "worker"], { env, encoding: "utf8" }).trim().split("\n");
  assert.equal(only.length, 1);
});

test("the argument hash is keyed: the same arguments hash differently under another log's key", (t) => {
  const a = createDecisionLog({ file: join(dir(t), "a.jsonl") });
  const b = createDecisionLog({ file: join(dir(t), "b.jsonl") });
  const args = { uid: "1_2", value: "1234" };
  a.append({ tool: "fill", verdict: "gated", args });
  b.append({ tool: "fill", verdict: "gated", args });
  assert.notEqual(readLast(a.file, 1)[0].argsHash, readLast(b.file, 1)[0].argsHash, "an unkeyed hash lets a short PIN be recovered from the log");
  assert.equal(statSync(`${a.file}.key`).mode & 0o777, 0o600);
  // The same log keeps its key across instances, so rows stay comparable.
  const again = createDecisionLog({ file: a.file });
  again.append({ tool: "fill", verdict: "gated", args });
  const [x, y] = readLast(a.file, 2);
  assert.equal(x.argsHash, y.argsHash);
});

test("a token-shaped path segment is hashed in the target, a readable one is kept", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "d.jsonl") });
  const token = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
  log.append({ tool: "navigate_page", verdict: "gated", args: { url: `https://x.test/reset/${token}/confirm` } });
  const raw = readFileSync(log.file, "utf8");
  assert.ok(!raw.includes(token));
  assert.match(readLast(log.file, 1)[0].target.url, /^https:\/\/x\.test\/reset\/~[0-9a-f]{8}\/confirm$/);
});

test("a key file that is not exactly 32 bytes is refused and never used or cached", (t) => {
  const d = dir(t);
  const file = join(d, "d.jsonl");
  writeFileSync(`${file}.key`, "");
  const log = createDecisionLog({ file });
  assert.throws(() => log.append({ tool: "fill", verdict: "gated", args: { value: "1234" } }), /not 32/);
  assert.equal(existsSync(file), false, "a row was written under a weak key");
  // Once the file is fixed the same instance recovers: nothing was cached.
  writeFileSync(`${file}.key`, Buffer.alloc(32, 7));
  log.append({ tool: "fill", verdict: "gated", args: { value: "1234" } });
  assert.equal(readLast(file, 1).length, 1);
});

test("the key is created atomically: no temp file is left and concurrent creators agree", async (t) => {
  const d = dir(t);
  const file = join(d, "d.jsonl");
  const logs = Array.from({ length: 6 }, () => createDecisionLog({ file }));
  await Promise.all(logs.map(async (l) => l.append({ tool: "click", verdict: "allowed", args: { uid: "1" } })));
  const hashes = new Set(readLast(file, 10).map((r) => r.argsHash));
  assert.equal(hashes.size, 1, "two instances ended up with different keys");
  assert.deepEqual(readdirSync(d).filter((f) => f.endsWith(".tmp")), []);
  assert.equal(statSync(`${file}.key`).size, 32);
});

test("a raw-door row keeps the person and profile and is attributed to machine-raw-cdp (LOR-932)", (t) => {
  const log = createDecisionLog({ file: join(dir(t), "d.jsonl") });
  log.append({ event: "raw", tool: "raw.websocket", verdict: "allowed", initiator: "machine-raw-cdp", person: "a@example.test", profile: "shop", args: {} });
  const [row] = readLast(log.file, 1);
  assert.deepEqual([row.event, row.initiator, row.person, row.profile], ["raw", "machine-raw-cdp", "a@example.test", "shop"]);
});
