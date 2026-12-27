// While a handoff is open the shim refuses every mutating call, and after it ends the
// first mutating call is refused until take_snapshot ran. The verdict is tested pure, then
// through the real shim (a real child process) against a fake escalation service that serves
// the real verdict function, so the protocol between the two is exercised, not assumed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const home = mkdtempSync(join(tmpdir(), "handoff-control-"));
process.env.HOME = home;
const HERE = dirname(fileURLToPath(import.meta.url));
const { controlVerdict, browserControl } = await import("./handoff-control.mjs");

test.after(() => rmSync(home, { recursive: true, force: true }));

const T0 = Date.parse("2026-10-05T10:00:00Z");
const open = { status: "open", exposed: true, reason: "Login su Buffer", resolvedAt: null };
const ended = { status: "closed", exposed: true, reason: "Login su Buffer", resolvedAt: new Date(T0).toISOString() };

test("an open handoff refuses, and says who has the screen", () => {
  const v = controlVerdict({ record: open, lastSnapshotAt: T0 + 5000 });
  assert.equal(v.allowed, false);
  assert.equal(v.code, "HUMAN_HAS_CONTROL");
  assert.match(v.reason, /Login su Buffer/);
});

test("the verdict says whether the person's own tap opened the handoff, and names no one else", () => {
  assert.equal(controlVerdict({ record: { ...open, requestedBy: "person" }, lastSnapshotAt: null }).heldBy, "person");
  for (const requestedBy of ["vera", "worker:task-7", undefined]) {
    assert.equal(controlVerdict({ record: { ...open, requestedBy }, lastSnapshotAt: null }).heldBy, "other");
  }
});

test("after the handoff ends, a snapshot from before it does not count; one after it does", () => {
  assert.equal(controlVerdict({ record: ended, lastSnapshotAt: null }).code, "SNAPSHOT_REQUIRED");
  assert.equal(controlVerdict({ record: ended, lastSnapshotAt: T0 - 1 }).code, "SNAPSHOT_REQUIRED");
  assert.equal(controlVerdict({ record: ended, lastSnapshotAt: T0 + 1 }).allowed, true);
});

test("a tool that does not change the page needs no re-read after a handoff, but is still held during one", () => {
  assert.equal(controlVerdict({ record: ended, lastSnapshotAt: null, mutating: false }).allowed, true);
  assert.equal(controlVerdict({ record: open, lastSnapshotAt: null, mutating: false }).code, "HUMAN_HAS_CONTROL");
});

test("a handoff that never exposed the screen demands no re-read; a profile with none is free", () => {
  assert.equal(controlVerdict({ record: { ...ended, exposed: false }, lastSnapshotAt: null }).allowed, true);
  assert.equal(controlVerdict({ record: null, lastSnapshotAt: null }).allowed, true);
});

test("browserControl maps the CDP port to a profile and reads that profile's own record", async () => {
  const { mkdirSync } = await import("node:fs");
  const dir = join(home, ".local/state/agent-handoff/by-profile");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "outpost.json"), JSON.stringify(open));
  const profiles = { list: async () => ({ profiles: [{ name: "outpost", cdpUrl: "http://127.0.0.1:9395" }, { name: "main", cdpUrl: "http://127.0.0.1:9391" }] }) };
  assert.equal((await browserControl({ payload: { cdpPort: 9395 }, profiles })).code, "HUMAN_HAS_CONTROL");
  const known = await browserControl({ payload: { cdpPort: 9391 }, profiles });
  assert.equal(known.allowed, true, "another profile is not held");
  assert.notEqual(known.verified, false, "a known profile with no handoff was looked at");
  // An answer that did not look says so, and the browser shim's frame check reads it as no frame.
  const unknown = await browserControl({ payload: { cdpPort: 9999 }, profiles });
  assert.equal(unknown.allowed, true, "unknown port: no objection");
  assert.equal(unknown.verified, false);
  const noPort = await browserControl({ payload: {}, profiles });
  assert.equal(noPort.allowed, true);
  assert.equal(noPort.verified, false);
  // A record that exists but cannot be read (corrupt here) may be an open handoff: no objection, but not looked at, so no frame.
  writeFileSync(join(dir, "main.json"), "{ not json");
  const corrupt = await browserControl({ payload: { cdpPort: 9391, mutating: false }, profiles });
  assert.equal(corrupt.allowed, true);
  assert.equal(corrupt.verified, false, "an unreadable record is not 'no handoff'");
  rmSync(join(dir, "main.json"));
  const disabled = await browserControl({ payload: { cdpPort: 9391 }, profiles: { list: async () => ({ enabled: false }) }, now: Date.now() + 10 * 60_000 });
  assert.equal(disabled.verified, false, "a harness with no browser profiles did not look");
  // A shim that runs with nobody watching is also told whether a password is being asked for, and only it.
  const secretHolds = () => [{ profile: "main", key: "r1", kind: "secret", ttlMs: 1000 }];
  const unattended = { cdpPort: 9391, mutating: false, unattended: true };
  const later = Date.now() + 20 * 60_000;
  assert.equal((await browserControl({ payload: unattended, profiles, now: later, secretHolds })).code, "PASSWORD_ASKED");
  const none = await browserControl({ payload: unattended, profiles, now: later, secretHolds: () => [] });
  assert.deepEqual([none.allowed, none.passwordChecked], [true, true]);
  assert.equal((await browserControl({ payload: unattended, profiles, now: later })).passwordChecked, undefined, "passwords not looked at is not said to be");
  assert.equal((await browserControl({ payload: { cdpPort: 9391, mutating: false }, profiles, now: later, secretHolds })).allowed, true, "a person's own chat is not held by this");
});

// --- the real shim ---------------------------------------------------------------------------

test("through the real shim: refused while open, refused until take_snapshot after, then through", async (t) => {
  let record = { ...open };
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/json/list") return res.end("[]");
      if (req.url === "/ensure") return res.end(JSON.stringify({ ok: true }));
      if (req.url === "/browser-gate/policy") return res.end(JSON.stringify({ classes: {}, risky: [] }));
      if (req.url === "/browser-gate/control") {
        const { lastSnapshotAt } = JSON.parse(body);
        return res.end(JSON.stringify(controlVerdict({ record, lastSnapshotAt })));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const port = fake.address().port;
  const childFile = join(home, "child.mjs");
  writeFileSync(
    childFile,
    `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran " + m.params.name }] } }) + "\\n");
});`,
  );
  const shim = spawn(
    process.execPath,
    [join(HERE, "../../../guard/mcp-shim.mjs"), "--", process.execPath, childFile, "--browserUrl", `http://127.0.0.1:${port}`],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_URL: `http://127.0.0.1:${port}/ensure` },
    },
  );
  t.after(() => {
    shim.kill();
    fake.close();
  });
  const lines = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(name) {
    id += 1;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })}\n`);
    const { value } = await lines.next();
    return JSON.parse(value).result.content[0].text;
  }

  assert.match(await call("click"), /^HUMAN_HAS_CONTROL/);
  assert.match(await call("type_text"), /^HUMAN_HAS_CONTROL/);
  assert.match(await call("select_page"), /^HUMAN_HAS_CONTROL/, "moving his window is held too, not only the gated tools");
  assert.equal(await call("list_pages"), "ran list_pages", "pure reads flow");
  assert.equal(await call("take_snapshot"), "ran take_snapshot", "reads still flow while he drives");
  // A snapshot taken while he drives is not a re-read after he hands back.
  record = { ...ended, resolvedAt: new Date(Date.now() + 50).toISOString() };
  await new Promise((r) => setTimeout(r, 100));
  assert.match(await call("click"), /^SNAPSHOT_REQUIRED/);
  assert.equal(await call("take_snapshot"), "ran take_snapshot");
  assert.equal(await call("click"), "ran click");
});

// --- the shim's cost on a box that never hands anything over ---------------------------------

async function shimAgainst(t, { onControl, env = {} }) {
  const fake = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/json/list") return res.end("[]");
      if (req.url === "/ensure") return res.end(JSON.stringify({ ok: true }));
      if (req.url === "/browser-gate/policy") return res.end(JSON.stringify({ classes: {}, risky: [] }));
      if (req.url === "/browser-gate/control") return onControl(res);
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const port = fake.address().port;
  const childFile = join(home, `child-${port}.mjs`);
  writeFileSync(
    childFile,
    `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran " + m.params.name }] } }) + "\\n");
});`,
  );
  const shim = spawn(process.execPath, [join(HERE, "../../../guard/mcp-shim.mjs"), "--", process.execPath, childFile, "--browserUrl", `http://127.0.0.1:${port}`], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_URL: `http://127.0.0.1:${port}/ensure`, ...env },
  });
  t.after(() => {
    shim.kill();
    fake.closeAllConnections?.();
    fake.close();
  });
  const lines = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (name) => {
    id += 1;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })}\n`);
    const { value } = await lines.next();
    return JSON.parse(value).result.content[0].text;
  };
}

test("a free answer is reused for tab and viewport tools, but a gated tool always asks", async (t) => {
  let asked = 0;
  const call = await shimAgainst(t, { onControl: (res) => { asked += 1; res.end(JSON.stringify({ allowed: true })); } });
  await call("select_page");
  await call("new_page");
  await call("resize_page");
  assert.equal(asked, 1, "three tab and viewport calls, one question");
  await call("click");
  await call("click");
  assert.equal(asked, 3, "every click asks: a person driving is hurt by those");
});

test("a control service that hangs costs tab and viewport tools one timeout, and a gated tool one per call", async (t) => {
  let asked = 0;
  const call = await shimAgainst(t, { env: { BROWSER_CONTROL_TIMEOUT_MS: "300" }, onControl: () => { asked += 1; /* never answers */ } });
  const t0 = Date.now();
  assert.equal(await call("select_page"), "ran select_page");
  assert.ok(Date.now() - t0 >= 250, "the first call waited for the timeout");
  const t1 = Date.now();
  for (let i = 0; i < 5; i++) assert.equal(await call("resize_page"), "ran resize_page");
  assert.equal(asked, 1, "the next five did not ask again");
  // Five waits would cost 1500 ms; the bound is far under that and far over scheduler jitter on a loaded runner.
  assert.ok(Date.now() - t1 < 1000, `the next five did not wait again (${Date.now() - t1} ms)`);
  const t2 = Date.now();
  assert.equal(await call("click"), "ran click");
  assert.equal(await call("click"), "ran click");
  assert.ok(Date.now() - t2 >= 500, "each gated call asked, and waited, itself");
  assert.equal(asked, 3);
});

test("a service that stalled once does not let a click or fill run unchecked while a person drives", async (t) => {
  let asked = 0;
  const call = await shimAgainst(t, {
    env: { BROWSER_CONTROL_TIMEOUT_MS: "250" },
    // The first question is never answered; every later one says a person has the screen.
    onControl: (res) => {
      asked += 1;
      if (asked === 1) return;
      res.end(JSON.stringify({ allowed: false, code: "HUMAN_HAS_CONTROL", reason: "driving" }));
    },
  });
  assert.equal(await call("click"), "ran click", "the stalled call fails open, as an unreachable service always did");
  assert.match(await call("click"), /^HUMAN_HAS_CONTROL/, "the next click asks again and is refused");
  assert.match(await call("fill"), /^HUMAN_HAS_CONTROL/);
  assert.equal(asked, 3);
  // Tab and viewport tools may ride the down window; they do not change the page under him.
  const t0 = Date.now();
  await call("select_page");
  assert.ok(Date.now() - t0 < 1000);
});

test("the refusal is worded in the tenant's language and names the tenant's owner, never a fixed first name", async () => {
  const { escalationText } = await import("../../render/chat-strings.mjs");
  const named = controlVerdict({ record: open, lastSnapshotAt: T0, text: escalationText("it-IT", "Giulia") });
  assert.match(named.reason, /^Questo browser lo sta guidando Giulia tramite un handoff \(Login su Buffer\)/);
  const client = controlVerdict({ record: open, lastSnapshotAt: T0, text: escalationText("en-US") });
  assert.match(client.reason, /^This browser is being driven by the owner through a handoff/);
  for (const text of [escalationText("it"), escalationText("en"), escalationText("it", "Giulia")]) {
    assert.doesNotMatch(controlVerdict({ record: open, lastSnapshotAt: T0, text }).reason, /Sam/);
  }
  assert.match(controlVerdict({ record: ended, lastSnapshotAt: null, text: escalationText("it") }).reason, /take_snapshot/);
});
