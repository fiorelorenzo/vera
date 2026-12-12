import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "websearch-session-"));
const TOKEN = "t".repeat(40);
writeFileSync(join(dir, "token"), `${TOKEN}\n`, { mode: 0o600 });
let child;
let base;

const post = (method, session) =>
  fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "WEBSEARCH_PORT", env: { WEBSEARCH_TOKEN_FILE: join(dir, "token") } });
  child = started.child;
  base = started.base;
});
after(() => {
  child?.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
});

test("a session id the server does not know is 404, a missing one 400, and a new initialize works again", async () => {
  const stale = await post("tools/list", "stale-123");
  assert.equal(stale.status, 404);
  assert.deepEqual((await stale.json()).error, { code: -32001, message: "Session not found" });
  assert.equal((await post("tools/list")).status, 400);
  const init = await post("initialize");
  assert.equal(init.status, 200);
  assert.equal((await post("tools/list", init.headers.get("mcp-session-id"))).status, 200);
});
