// LOR-966, LOR-807: the helper tests start their servers with. A server that listens reports the port it was given; one that dies first fails the test with its own output.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDeadPort, startListeningServer } from "./listening-server.fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "listening-server-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const script = (name, body) => {
  const file = join(dir, name);
  writeFileSync(file, body);
  return file;
};

test("a server given port 0 is read at the port it got, and it answers there", async (t) => {
  const file = script("ok.mjs", `import { createServer } from "node:http";
const server = createServer((req, res) => res.end("mine")).listen(Number(process.env.TEST_PORT), "127.0.0.1", () => console.log(\`listening on http://127.0.0.1:\${server.address().port}\`));`);
  const started = await startListeningServer({ script: file, portEnv: "TEST_PORT" });
  t.after(() => started.child.kill());
  assert.ok(started.port > 0);
  assert.equal(await (await fetch(`${started.base}/`)).text(), "mine");
});

test("a server that dies before it listens fails the start with what it printed", async () => {
  const file = script("dies.mjs", `console.error("boom: the tenant file is missing"); process.exit(1);`);
  await assert.rejects(startListeningServer({ script: file, portEnv: "TEST_PORT" }), /boom: the tenant file is missing/);
});

test("a dead port is held by the test, resets the connection and is released on close", async () => {
  const dead = await startDeadPort();
  await assert.rejects(fetch(`http://127.0.0.1:${dead.port}/health`));
  await dead.close();
  await assert.rejects(fetch(`http://127.0.0.1:${dead.port}/health`, { signal: AbortSignal.timeout(2000) }));
});
