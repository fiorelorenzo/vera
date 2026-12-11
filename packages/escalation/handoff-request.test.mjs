// LOR-521/LOR-674: the screen's address is never handed out (the head shows it over the signed-in session), and the tool's
// printed address (its path token included) must not reach the record, the log or the tool result, whatever fails inside
// `requestHandoff`; the loopback port the record keeps is cleared with the handoff. This drives the real `requestHandoff` in a child process against a fake
// browser front (the container adapter's own door, over a real socket) and a fake health endpoint, with the gate-creation step failing. What must not be kept now is the profile's
// bearer, which the adapter sends to the front to open the screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { writeBrowserSecret, writeTenant } from "../dispatch-mcp/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("a gate-creation failure leaves no screen address in the record, the mirror, the log or the result, and the kept port is cleared", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "handoff-request-"));
  const front = await startFakeFront();
  // The gate store cannot be created (its parent is a file), so the gate-creating step fails.
  writeFileSync(join(home, "not-a-directory"), "x");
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

  const child = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    const r = await requestHandoff({ profile: "personal", reason: "Login su Buffer", requestedBy: "assistant" });
    process.stdout.write(JSON.stringify(r));
  `;
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", child], {
      env: { ...process.env, HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: join(home, "not-a-directory", "gates") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}\n${stderr}`))));
  });
  const result = JSON.parse(out);
  assert.equal(result.granted, false);
  assert.match(result.reason, /gate creation failed|creazione del gate fallita/, `the failure being tested must be the gate step: ${result.reason}`);

  const state = join(home, ".local/state/agent-handoff");
  const files = [join(state, "current.json"), join(state, "handoff.log"), ...readdirSync(join(state, "by-profile")).map((n) => join(state, "by-profile", n))];
  const everything = [out, ...files.map((f) => readFileSync(f, "utf8"))].join("\n");
  assert.doesNotMatch(everything, /\/h\/[0-9a-f-]{36}\//, "no /h/ link is minted any more");
  assert.ok(front.calls.some((call) => call.action === "open"), "the screen was opened: the failure is after it, as the test needs");
  assert.equal(everything.includes(front.bearer), false, "the profile's bearer, which opened the screen, is never kept");
  assert.equal(result.url, undefined, "the result carries no url");
  assert.equal(JSON.parse(readFileSync(join(state, "current.json"), "utf8")).screen, null, "the terminal transition cleared the screen port");
  assert.equal(existsSync(join(state, "links")), false, "no link store is created");
});

test("a tenant with the browser panel off is refused before anything is opened: there is nowhere to show the screen (LOR-674)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "handoff-nopanel-"));
  const front = await startFakeFront();
  const tenantDir = join(home, "tenant");
  writeTenant(tenantDir, { browserPorts: { personal: front.port, studio: 59394 } });
  writeBrowserSecret(join(home, "clients"));
  writeFileSync(join(tenantDir, "tenant.yaml"), readFileSync(join(tenantDir, "tenant.yaml"), "utf8").replace("browserPanel: true", "browserPanel: false"));
  t.after(async () => {
    await front.close();
    rmSync(home, { recursive: true, force: true });
  });
  const child = `
    const { requestHandoff } = await import(${JSON.stringify(join(HERE, "handoff.mjs"))});
    process.stdout.write(JSON.stringify(await requestHandoff({ profile: "personal", reason: "Login su Buffer", requestedBy: "assistant" })));
  `;
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", child], { env: { ...process.env, HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, "clients") }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}\n${stderr}`))));
  });
  const result = JSON.parse(out);
  assert.equal(result.granted, false);
  assert.match(result.reason, /browser panel|pannello del browser/);
  assert.deepEqual(front.calls, [], "the browser's screen door was never asked");
  assert.equal(existsSync(join(home, ".local/state/agent-handoff/current.json")), false, "no handoff record was written");
});
