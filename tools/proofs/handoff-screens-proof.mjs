#!/usr/bin/env node
// Two and three handoff screens at once on real browser containers, and what each costs.
//
//   node tools/proofs/handoff-screens-proof.mjs [--image <ref>]
//
// Three throwaway profiles of an invented tenant (`homebase`, containers prefixed `proofhs-`) are started from the browser image on this box, handed over one after
// another with the product's own `requestHandoff`, watched through the product's screen route by a viewer that keeps asking for the whole picture, and closed again.
// It checks that each opens and closes on its own, that one going back to headless leaves the others open and streaming, and that the full-screen fit and the idle pin
// stay per profile; then it prints memory and CPU for 0, 1, 2 and 3 screens. Its containers, volumes and networks are removed when it ends, however it ends.
// Nothing of an installation is read or touched.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { writeBrowserSecret, writeTenant } from "../../src/shared/multi-user.fixture.mjs";

const run = promisify(execFile);
const PREFIX = "proofhs-";
const PROFILES = ["personal", "studio", "chat"];
const SAMPLES = 6;
const flag = process.argv.indexOf("--image");
const image = flag > 0 ? process.argv[flag + 1] : null;

const freePort = () =>
  new Promise((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const step = (line) => console.log(`- ${line}`);

const home = mkdtempSync(join(tmpdir(), "handoff-screens-"));
const ports = Object.fromEntries(await Promise.all(PROFILES.map(async (p) => [p, await freePort()])));
const tenantDir = join(home, "tenant");
writeTenant(tenantDir, { browserPorts: { personal: ports.personal, studio: ports.studio } });
const file = join(tenantDir, "tenant.yaml");
const voices = `  prefix: ${PREFIX}\n${image ? `  image: ${image}\n` : ""}  voices:\n    chat:\n      port: ${ports.chat}\n`;
const text = readFileSync(file, "utf8").replace("  prefix: homebase-\n  voices:\n", voices);
assert.ok(text.includes(PREFIX), "the fixture's browser block was not found");
writeFileSync(file, text);
writeBrowserSecret(join(home, "clients"));
writeFileSync(join(home, "clients", "homebase", "browser-master.secret"), `${randomBytes(32).toString("hex")}\n`);
const health = createServer((_, res) => res.end(JSON.stringify({ ok: true })));
await new Promise((r) => health.listen(0, "127.0.0.1", r));
// An installation's own settings, inherited from the shell, would point the run back at its files.
for (const name of ["VERA_STATE_DIR", "BROWSER_PROFILE_RECORDS_FILE", "BROWSER_DECISION_LOG", "BROWSER_CHALLENGE_LOG"]) delete process.env[name];
Object.assign(process.env, {
  HOME: home,
  VERA_TENANT_DIR: tenantDir,
  VERA_CLIENTS_DIR: join(home, "clients"),
  ESCALATION_PORT: String(health.address().port),
  ESCALATION_GATES_DIR: join(home, "gates"),
  // Never the box's own broker or chat.
  BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure",
  LIBRECHAT_INBOX_URL: "http://127.0.0.1:1/api/tenant/inbox",
  LIBRECHAT_PUSH_FILE: join(home, "push.json"),
});

const handoff = await import("../../src/services/escalation/handoff.mjs");
const { createScreenRoute } = await import("../../src/services/escalation/screen-route.mjs");
const { createScreenFit } = await import("../../src/services/escalation/screen-fit.mjs");
const { served } = await import("../../src/services/escalation/served.mjs");
const browsers = served().browserProfiles;
// `served` answers "no browser" for a tenant file that does not load: say so here rather than at the first container.
assert.equal(typeof browsers.reset, "function", "the throwaway tenant did not load");

const OWNER = { userId: "u-proof", email: "alice@example.com", isOwner: false };
const tenant = () => {
  const t = handoff.servedTenant();
  // The fixture gives its browser mounts to other people; here all three are the one person's.
  return { ...t, servers: [...t.servers.filter((s) => !PROFILES.some((p) => s.name === `browser-${p}`)), ...PROFILES.map((p) => ({ name: `browser-${p}`, owner: OWNER.email }))] };
};
const fit = createScreenFit({ dir: join(home, "fit"), cdpPortOf: async () => null, driverOf: (p) => browsers.screenDriver(p) });
const route = createScreenRoute({
  tenant,
  profileRecords: () => ({}),
  screenHeaders: (p) => browsers.screenHeaders(p),
  keyRefusal: () => null,
  authorize: () => ({ ok: true, caller: OWNER }),
  openHandoffOn: handoff.openHandoffOn,
  isHandoffOpen: handoff.isHandoffOpen,
  endHandoff: handoff.endHandoff,
  answerGate: async () => {},
});
const server = createServer((_, res) => res.writeHead(404).end());
server.on("upgrade", (req, socket, head) => route.upgrade(req, socket, head));
await new Promise((r) => server.listen(0, "127.0.0.1", r));

/** A noVNC stand-in: completes the RFB handshake over the WebSocket and then asks for the whole picture five times a second. Counts the bytes it is sent. */
function viewer(profile) {
  const socket = connect(server.address().port, "127.0.0.1");
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  let stage = 0;
  let rfb = Buffer.alloc(0);
  let timer = null;
  const state = { socket, bytes: 0, refused: null, stage: () => stage, close: () => (clearInterval(timer), socket.destroy()) };
  const send = (payload) => {
    const mask = randomBytes(4);
    const body = Buffer.from(payload).map((b, i) => b ^ mask[i % 4]);
    socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, body]));
  };
  socket.on("connect", () =>
    socket.write(`GET /head/screen/${profile} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${randomBytes(16).toString("base64")}\r\nsec-websocket-protocol: binary\r\n\r\n`),
  );
  socket.on("error", () => {});
  socket.on("close", () => clearInterval(timer));
  socket.on("data", (chunk) => {
    if (upgraded) state.bytes += chunk.length;
    // After the handshake the picture is only counted.
    if (stage === 4) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = buffer.subarray(0, 20).toString();
      if (!status.includes(" 101 ")) {
        state.refused = status;
        return void socket.destroy();
      }
      buffer = buffer.subarray(end + 4);
      upgraded = true;
    }
    while (buffer.length >= 2) {
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        at = 4;
      }
      if (buffer.length < at + length) return;
      const data = buffer.subarray(at, at + length);
      buffer = buffer.subarray(at + length);
      // RFB is a stream: what one message holds is not where the protocol's messages end.
      rfb = Buffer.concat([rfb, data]);
      if (stage === 0 && rfb.length >= 12) {
        rfb = rfb.subarray(12);
        send(Buffer.from("RFB 003.008\n"));
        stage = 1;
      }
      if (stage === 1 && rfb.length >= 1 && rfb.length >= 1 + rfb[0]) {
        rfb = rfb.subarray(1 + rfb[0]);
        send(Buffer.from([1])); // security type None
        stage = 2;
      }
      if (stage === 2 && rfb.length >= 4) {
        rfb = rfb.subarray(4); // SecurityResult
        send(Buffer.from([1])); // ClientInit, shared
        stage = 3;
      }
      if (stage === 3 && rfb.length >= 24) {
        const request = Buffer.alloc(10);
        request[0] = 3;
        request.writeUInt16BE(rfb.readUInt16BE(0), 6);
        request.writeUInt16BE(rfb.readUInt16BE(2), 8);
        timer = setInterval(() => send(request), 200);
        stage = 4;
        return;
      }
    }
  });
  return state;
}

const container = (p) => `${PREFIX}homebase--${p}`;
async function mib(value) {
  const [, n, unit] = /^([\d.]+)\s*(\w+)/.exec(value);
  return Number(n) * { B: 1 / 1024 / 1024, KiB: 1 / 1024, MiB: 1, GiB: 1024 }[unit];
}
/** Memory and CPU of the three browser containers together, the mean of `SAMPLES` readings. */
async function measure(label) {
  await sleep(5000);
  let memory = 0;
  let cpu = 0;
  const perProfile = Object.fromEntries(PROFILES.map((p) => [p, 0]));
  for (let i = 0; i < SAMPLES; i++) {
    const { stdout } = await run("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}", ...PROFILES.map(container)]);
    for (const line of stdout.trim().split("\n")) {
      const [name, used, percent] = line.split("\t");
      const m = await mib(used.split("/")[0].trim());
      memory += m / SAMPLES;
      cpu += Number.parseFloat(percent) / SAMPLES;
      perProfile[PROFILES.find((p) => name === container(p))] += m / SAMPLES;
    }
  }
  return { label, memory: Math.round(memory), cpu: Math.round(cpu * 10) / 10, perProfile: PROFILES.map((p) => Math.round(perProfile[p])).join(" / ") };
}

const viewers = {};
const rows = [];
async function cleanup() {
  for (const v of Object.values(viewers)) v.close();
  route.close();
  server.closeAllConnections();
  server.close();
  health.close();
  for (const p of PROFILES) {
    await browsers.reset({ name: p }).catch((e) => console.error(`could not remove ${p}: ${e.message}`));
    await run("docker", ["volume", "rm", `${container(p)}--workspace`]).catch(() => {});
  }
  const { stdout } = await run("docker", ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=${PREFIX}`]);
  const volumes = await run("docker", ["volume", "ls", "--format", "{{.Name}}", "--filter", `name=${PREFIX}`]);
  const networks = await run("docker", ["network", "ls", "--format", "{{.Name}}", "--filter", `name=${PREFIX}`]);
  console.log(`left behind: containers [${stdout.trim()}] volumes [${volumes.stdout.trim()}] networks [${networks.stdout.trim()}]`);
  rmSync(home, { recursive: true, force: true });
}

// A signal skips `finally`: the containers are removed here too.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => void cleanup().finally(() => process.exit(code)));
}

try {
  mkdirSync(join(home, "fit"), { recursive: true });
  for (const p of PROFILES) await browsers.up({ name: p });
  step(`three profiles up headless on ${Object.values(ports).join(", ")}`);
  rows.push(await measure("no screen"));

  const granted = {};
  for (const [i, p] of PROFILES.entries()) {
    const result = await handoff.requestHandoff({ profile: p, reason: "proof", requestedBy: "vera", userId: OWNER.userId });
    assert.equal(result.granted, true, result.reason);
    result.outcome.catch(() => {});
    granted[p] = result;
    viewers[p] = viewer(p);
    await until(`a picture of ${p}`, () => {
      assert.equal(viewers[p].refused, null, `the screen of ${p} did not upgrade`);
      return viewers[p].bytes > 100_000;
    }).catch((e) => {
      throw new Error(`${e.message} (handshake stage ${viewers[p].stage()}, ${viewers[p].bytes} bytes)`);
    });
    step(`${p} handed over and streaming`);
    rows.push(await measure(`${i + 1} screen${i ? "s" : ""}, each viewed`));
  }
  assert.equal(handoff.currentHandoffs().length, 3);
  assert.equal((await handoff.requestHandoff({ profile: "studio", reason: "again", requestedBy: "vera" })).granted, false);
  step("a second handoff on a held profile is refused");
  for (const p of PROFILES) assert.equal((await browsers.isPinned({ name: p })).pinned, true, `${p} is pinned`);
  step("each profile is pinned against the idle stop");

  const geometry = async (p) => /current (\d+) x (\d+)/.exec(await (await browsers.screenDriver(p)).xrandr([])).slice(1).join("x");
  const before = await geometry("studio");
  const fitted = await fit.fit("personal", granted.personal.id, { width: 900, height: 700 });
  assert.equal(fitted.ok, true, fitted.reason);
  assert.notEqual(await geometry("personal"), before);
  assert.equal(await geometry("studio"), before, "fitting one screen leaves the other's size");
  await fit.restore("personal");
  step(`the fit resized personal to ${fitted.width}x${fitted.height} and left studio at ${before}`);

  assert.deepEqual(await handoff.endHandoff({ profile: "personal" }), { closed: true, profile: "personal" });
  await until("personal's socket to close", () => viewers.personal.socket.destroyed || viewers.personal.socket.readableEnded);
  await until("personal to be headless again", async () => !(await browsers.isPinned({ name: "personal" })).pinned);
  assert.equal(await browsers.screenState({ profile: "personal" }), "closed");
  for (const p of ["studio", "chat"]) {
    assert.equal(await browsers.screenState({ profile: p }), "open", `${p} stays open`);
    assert.equal((await browsers.isPinned({ name: p })).pinned, true);
    const bytes = viewers[p].bytes;
    await until(`${p} to keep streaming`, () => viewers[p].bytes > bytes);
  }
  assert.deepEqual(handoff.currentHandoffs().map((h) => h.profile).sort(), ["chat", "studio"]);
  step("personal closed and went back to headless; studio and chat stayed open and streaming");
  rows.push(await measure("after closing one"));

  for (const p of ["studio", "chat"]) assert.equal((await handoff.endHandoff({ profile: p })).closed, true);
  assert.deepEqual(handoff.currentHandoffs(), []);
  step("all closed");

  console.log("\n| state | memory, three browsers (MiB) | CPU, three browsers (%) | per profile (MiB) |\n|---|---|---|---|");
  for (const r of rows) console.log(`| ${r.label} | ${r.memory} | ${r.cpu} | ${r.perProfile} |`);
  console.log("\nPASS");
} catch (e) {
  console.error(`FAIL: ${e.stack ?? e.message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
process.exit();
