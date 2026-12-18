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

test("the endpoint is stateless: no session id is issued, a missing or stale one is ignored, and a standing stream is a 405", async () => {
  for (const session of [undefined, "stale-123"]) assert.equal((await post("tools/list", session)).status, 200, `session ${session}`);
  const init = await post("initialize");
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("mcp-session-id"), null);
  assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  assert.equal((await fetch(`${base}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
});
