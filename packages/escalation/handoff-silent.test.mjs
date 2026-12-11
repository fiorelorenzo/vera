// A screen the person took from the browser panel is already in front of them: its gate is created silent, so no push goes to
// their devices. A handoff the assistant (or a worker) asks for is not silent. Drives the real `requestHandoff` in a child
// process against a fake browser front (the container adapter's own door, over a real socket), a fake health endpoint and a real gate store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { writeBrowserSecret, writeTenant } from "../dispatch-mcp/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

async function handoffBy(t, requestedBy) {
  const home = mkdtempSync(join(tmpdir(), "handoff-silent-"));
  const front = await startFakeFront();
  const tenantDir = join(home, "tenant");
  writeTenant(tenantDir, { browserPorts: { personal: front.port, studio: 59394 } });
  writeBrowserSecret(join(home, "clients"));
  const health = createServer((_, res) => res.end(JSON.stringify({ ok: true })));
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await front.close();
    health.close();
    rmSync(home, { recursive: true, force: true });
  });
  const gates = join(home, "gates");
  const child = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const r = await requestHandoff({ profile: "personal", reason: "Login", requestedBy: ${JSON.stringify(requestedBy)} });
    process.stdout.write(JSON.stringify({ granted: r.granted, reason: r.reason }));
    process.exit(0);
  `;
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", child], {
      env: { ...process.env, HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: gates },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}\n${stderr}`))));
  });
  assert.equal(JSON.parse(out).granted, true, out);
  const files = readdirSync(gates).filter((f) => /^gate-.*\.json$/.test(f) && !f.includes("resolved"));
  assert.equal(files.length, 1);
  return JSON.parse(readFileSync(join(gates, files[0]), "utf8"));
}

test("a handoff the person started from the panel makes a silent gate", async (t) => {
  const gate = await handoffBy(t, "person");
  assert.equal(gate.kind, "handoff");
  assert.equal(gate.silent, true);
});

test("a handoff the assistant asked for is pushed as ever", async (t) => {
  const gate = await handoffBy(t, "assistant");
  assert.equal(gate.kind, "handoff");
  assert.equal("silent" in gate, false);
});
