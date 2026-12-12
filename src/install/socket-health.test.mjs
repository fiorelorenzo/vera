import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { socketProblem } from "./socket-health.mjs";

const dir = mkdtempSync(join(tmpdir(), "socket-health-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "socket-health.mjs");

test("a socket that accepts is healthy; a missing one and one nobody listens on say which they are", async () => {
  const path = join(dir, "up.sock");
  const server = await new Promise((resolve) => { const s = createServer((c) => c.end()).listen(path, () => resolve(s)); });
  assert.equal(await socketProblem(path), null);
  assert.equal(await socketProblem(join(dir, "missing.sock")), "no such socket");
  server.close();
  writeFileSync(join(dir, "plain"), "x");
  assert.match(await socketProblem(join(dir, "plain")), /ECONNREFUSED|ENOTSOCK|nothing listens/);
});

test("the command exits 0 when every path answers and 1 naming the first that does not", async () => {
  const path = join(dir, "cmd.sock");
  const server = await new Promise((resolve) => { const s = createServer((c) => c.end()).listen(path, () => resolve(s)); });
  try {
    const ok = spawnSync(process.execPath, [SCRIPT, path], { encoding: "utf8" });
    assert.equal(ok.status, 0);
    const bad = spawnSync(process.execPath, [SCRIPT, path, join(dir, "gone.sock")], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /gone\.sock: no such socket/);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" }).status, 2);
  } finally {
    server.close();
  }
  void execFileSync;
});
