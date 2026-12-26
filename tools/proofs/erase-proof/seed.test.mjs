import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEAD_SCRIPT } from "./seed.mjs";

test("the head's script gives a long answer whole through a pipe", async (t) => {
  // The script loads the head's alias and database modules before it asks; stand-ins for both, where `require` looks.
  const head = mkdtempSync(join(tmpdir(), "erase-head-"));
  t.after(() => rmSync(head, { recursive: true, force: true }));
  for (const [name, source] of [["module-alias", "exports.addAlias = () => {};"], ["~/db", "exports.connectDb = async () => {};"]]) {
    mkdirSync(join(head, "node_modules", name), { recursive: true });
    writeFileSync(join(head, "node_modules", name, "index.js"), source);
  }
  const jobs = "x".repeat(300_000);
  const server = createServer((_req, res) => res.end(JSON.stringify({ jobs })));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());

  const child = spawn(process.execPath, ["-"], { cwd: head, env: { PROOF_MODE: "http", PORT: String(server.address().port), SEED: JSON.stringify({ method: "GET", route: "/" }) }, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.end(HEAD_SCRIPT);
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const code = await new Promise((done) => child.on("close", done));

  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString().replace(/^ANSWER:/, "")), { status: 200, body: { jobs } });
});
