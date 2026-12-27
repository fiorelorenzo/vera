// proves `src/services/escalation` runs the exact same code paths for a tenant with no browser as for one with it, instead of crashing the first
// time a browser call would have happened. The served tenant (`served.mjs`) decides the profiles; everything else about the process
// (credentials, state paths, `PORT`) is left exactly as production configures it, isolated into a fresh `$HOME` so this never touches
// `vera-escalation.service`'s own state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTenant } from "../../shared/multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

// The handshake nonce from RFC 6455's own example, encoded here so no key-shaped literal is committed.
const WS_NONCE = Buffer.from("the sample nonce").toString("base64");

const HERE = dirname(fileURLToPath(import.meta.url));

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return res.json();
    } catch (e) {
      lastError = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server never answered ${url}: ${lastError?.message}`);
}

test("server.mjs starts, serves /health, and a handoff to a profile that does not exist is refused cleanly", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "escalation-none-"));
  const { child, port, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { ...process.env, HOME: home, VERA_TENANT_DIR: join(home, "no-tenant") } });

  const savedEnv = { HOME: process.env.HOME, VERA_TENANT_DIR: process.env.VERA_TENANT_DIR, ESCALATION_PORT: process.env.ESCALATION_PORT, PATH: process.env.PATH };
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  try {
    const health = await waitForHealth(`http://127.0.0.1:${port}/health`, 10_000);
    assert.equal(health.ok, true, "the server did not report ok:true");
    assert.equal(typeof health.trackedGates, "number");
  } catch (e) {
    throw new Error(`${e.message}\nchild stderr:\n${output()}`);
  }

  // "refuses cleanly": `requestHandoff`, not the HTTP `/browser-gate`
  // route. That route deliberately answers immediately and resolves the real gate broker call
  // fire-and-forget (`server.mjs`'s own comment on why: an MCP client gives up long before a
  // gate resolves), so its HTTP response never carries the eventual outcome.
  // `requestHandoff` is the function that route's sibling ultimately calls into, and it reaches
  // a clean refusal before ever touching the run/task
  // bookkeeping, because `browserProfiles.handoff()` is checked first. Importing it here, in
  // this same process, with the identical `ESCALATION_PORT`/`HOME` the
  // spawned server above was given, exercises the exact same code path that process resolved.
  // The tenant has the browser panel on (a handoff is refused without it), so the browser containers' own answer is the one read.
  writeTenant(join(home, "tenant"));
  process.env.HOME = home;
  process.env.VERA_TENANT_DIR = join(home, "tenant");
  process.env.ESCALATION_PORT = String(port);
  // An engine that has made no profile, so neither the machine's own engine nor its browser broker is asked.
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  const { requestHandoff } = await import(`./handoff.mjs?t=${Date.now()}`);
  const result = await requestHandoff({ userId: "u-owner", profile: "test-profile", reason: "prove an unknown profile is refused cleanly" });
  assert.equal(result.granted, false, "requestHandoff granted a handoff to a profile that does not exist");
  assert.match(result.reason, /no profile "test-profile"/, `reason did not name the missing profile: ${result.reason}`);

  // `page` is model-supplied and CDP's `/json/new` would load `file:` or `chrome:` URLs.
  for (const page of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "https://a b"]) {
    await assert.rejects(
      () => requestHandoff({ userId: "u-owner", profile: "test-profile", reason: "x", page }),
      /http\(s\)/i,
      `requestHandoff accepted page ${page}`,
    );
  }
});

// A state file written while gates went to Linear (a session and an approver per gate) is
// still read; nothing there is needed any more, and the service starts.
test("server.mjs starts on a state file in the pre-ENG-585 shape and counts its gates", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "escalation-oldstate-"));
  mkdirSync(join(home, ".local/state/agent-escalation"), { recursive: true });
  writeFileSync(
    join(home, ".local/state/agent-escalation/state.json"),
    JSON.stringify({
      postedGates: { gate_old: { sessionId: "s1", issueIdentifier: "ENG-1", runId: "r1", approverId: "u1", postedAt: "2026-10-01T00:00:00.000Z", resolvedAt: "2026-10-01T00:05:00.000Z" } },
      sessionToGate: { s1: "gate_old" },
    }),
  );
  const { child, port, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { ...process.env, HOME: home, VERA_TENANT_DIR: join(home, "no-tenant") } });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  try {
    const health = await waitForHealth(`http://127.0.0.1:${port}/health`, 10_000);
    assert.equal(health.trackedGates, 1);
    assert.deepEqual(health.stuckGates, []);
  } catch (e) {
    throw new Error(`${e.message}\nchild stderr:\n${output()}`);
  }
  const gone = await fetch(`http://127.0.0.1:${port}/escalation/webhook`, { method: "POST", body: "{}" });
  assert.equal(gone.status, 404, "no inbound webhook is served any more");
});

// The head cannot sign a push, so it leaves close requests in the push state directory and
// this service sends them. With no subscription recorded nothing is sent, but the request must be
// taken out (deleted before it is acted on) within a few seconds of arriving.
test("server.mjs takes the head's close requests out of the push state directory", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "escalation-close-"));
  const requests = join(home, ".local/state/vera/no-tenant/push/close-requests");
  mkdirSync(requests, { recursive: true });
  const { child, port, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { ...process.env, HOME: home, VERA_TENANT_DIR: join(home, "no-tenant") } });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  await waitForHealth(`http://127.0.0.1:${port}/health`, 10_000);
  writeFileSync(join(requests, `${Date.now()}-t.json`), JSON.stringify({ conversationId: "conv-1", at: Date.now() }));
  const deadline = Date.now() + 8_000;
  while (readdirSync(requests).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(readdirSync(requests), [], "the request was drained");
});

// The screen's doors on the real service. Without the head's key nothing opens (a service with no key answers nobody), and the
// upgrade refuses a Host that is not the service's own loopback name before it reads anything else.
test("/head/screen answers nobody without the head's key, and an upgrade with a foreign Host or no key is cut", async (t) => {
  const { connect } = await import("node:net");
  const home = mkdtempSync(join(tmpdir(), "escalation-screen-"));
  const { child, port, output } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "ESCALATION_PORT", env: { ...process.env, HOME: home, VERA_TENANT_DIR: join(home, "no-tenant") } });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  try {
    await waitForHealth(`http://127.0.0.1:${port}/health`, 10_000);
  } catch (e) {
    throw new Error(`${e.message}\nchild stderr:\n${output()}`);
  }

  for (const path of ["/head/screen/status", "/head/screen/done"]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile: "personal" }) });
    assert.ok([403, 503].includes(res.status), `${path} answered ${res.status} with no key`);
    assert.equal((await res.json()).ok, false);
  }

  const upgrade = (host, extra = "") =>
    new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let raw = "";
      socket.on("connect", () => socket.write(`GET /head/screen/personal HTTP/1.1\r\nhost: ${host}\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${WS_NONCE}\r\n${extra}\r\n`));
      socket.on("data", (d) => (raw += d.toString("latin1")));
      socket.on("error", () => {});
      socket.on("close", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1])));
      setTimeout(() => socket.destroy(), 3000).unref();
    });
  assert.equal(await upgrade("evil.example"), 403, "a foreign Host is cut");
  assert.ok([403, 503].includes(await upgrade(`127.0.0.1:${port}`)), "no key: refused before anything is dialed (this service has no key file here, so it answers nobody)");
  assert.ok([403, 503].includes(await upgrade(`127.0.0.1:${port}`, "x-browser-gate-key: nope\r\n")), "a wrong key is refused");
  assert.ok([403, 503].includes(await upgrade(`127.0.0.1:${port}`, "origin: https://evil.example\r\nx-browser-gate-key: nope\r\n")), "a browser Origin is refused");
});
