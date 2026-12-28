// The host test sandbox (`setup.mjs`) and the prerequisite rule (`prerequisites.mjs`), each driven the way a test file meets it: a fresh node process
// that loads the preload and prints what it sees.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBinary, inCi, needs, needsBinary, optIn } from "./prerequisites.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETUP = join(HERE, "setup.mjs");

/** Runs `script` in a node process with the preload, under the environment `env` (and PATH): its stdout JSON, its status and its stderr. */
function underSandbox(script, env = {}) {
  const r = spawnSync(process.execPath, ["--import", SETUP, "--input-type=module", "-e", script], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  return { status: r.status, stderr: r.stderr, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
}

test("a process gets a home, temp dir and roots of its own, removed when it ends, and sees nothing of the caller's tenant or credentials", () => {
  const dirs = [];
  for (let i = 0; i < 2; i++) {
    const { status, out } = underSandbox(
      `import fs from "node:fs"; import os from "node:os"; const e = process.env;
       console.log(JSON.stringify({ home: e.HOME, tmp: os.tmpdir(), xdg: [e.XDG_CONFIG_HOME, e.XDG_CACHE_HOME, e.XDG_DATA_HOME, e.XDG_STATE_HOME, e.XDG_RUNTIME_DIR], roots: [e.VERA_CONFIG_HOME, e.VERA_TENANTS_ROOT, e.VERA_CLIENTS_DIR],
         leaked: ["VERA_TENANT_DIR", "VERA_VAULT_KEY_FILE", "GH_TOKEN", "SSH_AUTH_SOCK", "ANTHROPIC_API_KEY", "LIBRECHAT_URL", "BROWSER_GATE_KEY"].filter((n) => n in e),
         kept: [e.CI, e.LANG, e.TZ], writable: fs.statSync(e.HOME).isDirectory() && fs.statSync(os.tmpdir()).isDirectory() }))`,
      { HOME: "/home/real", VERA_TENANT_DIR: "/home/real/tenant", VERA_VAULT_KEY_FILE: "/home/real/vault.key", GH_TOKEN: "x", SSH_AUTH_SOCK: "/run/agent", ANTHROPIC_API_KEY: "k", LIBRECHAT_URL: "http://real", BROWSER_GATE_KEY: "k", XDG_CONFIG_HOME: "/home/real/.config", CI: "true", LANG: "C", TZ: "UTC" },
    );
    assert.equal(status, 0);
    assert.notEqual(out.home, "/home/real");
    assert.ok(out.xdg.every((p) => p.startsWith(out.home) || p.includes("vera-test-")), `XDG paths stay in the sandbox: ${out.xdg}`);
    assert.ok(out.tmp.includes("vera-test-") && out.home.includes("vera-test-"));
    assert.ok(out.roots.every((p) => p.startsWith(out.home)), `the product's roots stay in the sandbox: ${out.roots}`);
    assert.deepEqual(out.leaked, []);
    assert.deepEqual(out.kept, ["true", "C", "UTC"]);
    assert.equal(out.writable, true);
    assert.equal(existsSync(out.home), false, "the directory is removed when the process ends");
    dirs.push(out.home);
  }
  assert.notEqual(dirs[0], dirs[1], "each process has a directory of its own");
});

test("a process a test starts shares the directory of its file, and git commits with the sandbox's identity", () => {
  const { out } = underSandbox(
    `import { execFileSync, spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
     const child = spawnSync(process.execPath, ["-e", "console.log(process.env.HOME)"], { encoding: "utf8" }).stdout.trim();
     const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-")); const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
     git("init", "-q"); fs.writeFileSync(path.join(repo, "f"), "x"); git("add", "f"); git("commit", "-q", "-m", "m");
     console.log(JSON.stringify({ same: child === process.env.HOME, author: git("log", "-1", "--format=%an <%ae>"), branch: git("branch", "--show-current") }))`,
  );
  assert.deepEqual(out, { same: true, author: "Test <test@example.test>", branch: "main" });
});

test("a process a test file starts keeps the variables the test sets for it, even when the test drops NODE_TEST_CONTEXT, and the next file gets a home of its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-files-"));
  try {
    for (const name of ["a", "b"]) {
      writeFileSync(join(dir, `${name}.test.mjs`), `import { test } from "node:test"; import { spawnSync } from "node:child_process"; import { appendFileSync } from "node:fs";
        test("x", () => {
          process.env.VERA_TENANT_DIR = "/tenant-of-the-test"; delete process.env.NODE_TEST_CONTEXT;
          const child = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify([process.env.HOME, process.env.VERA_TENANT_DIR]))"], { encoding: "utf8" });
          appendFileSync(${JSON.stringify(join(dir, "seen.jsonl"))}, JSON.stringify({ file: ${JSON.stringify(name)}, home: process.env.HOME, child: JSON.parse(child.stdout) }) + "\\n");
        });`);
    }
    const r = spawnSync(process.execPath, ["--import", SETUP, "--test", join(dir, "a.test.mjs"), join(dir, "b.test.mjs")], { encoding: "utf8", env: { PATH: process.env.PATH, NODE_OPTIONS: `--import ${SETUP}` } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const seen = readFileSync(join(dir, "seen.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(seen.length, 2);
    for (const one of seen) assert.deepEqual(one.child, [one.home, "/tenant-of-the-test"], "the child shares its file's home and keeps what the test set");
    assert.notEqual(seen[0].home, seen[1].home);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a test file that never ends is ended at the limit and names itself, with what held it open, and the files after it are still reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-hang-"));
  try {
    writeFileSync(join(dir, "a-hangs.test.mjs"), `import { test } from "node:test"; test("passes and leaves a timer", () => { setInterval(() => {}, 1000); });`);
    writeFileSync(join(dir, "b-fine.test.mjs"), `import { test } from "node:test"; test("the next file", () => {});`);
    const r = spawnSync(process.execPath, ["--import", SETUP, "--test", "--test-reporter=spec", join(dir, "a-hangs.test.mjs"), join(dir, "b-fine.test.mjs")], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, VERA_TEST_FILE_LIMIT_MS: "1500" } });
    const said = r.stdout + r.stderr;
    assert.equal(r.status, 1, said);
    assert.match(said, /a-hangs\.test\.mjs is still running after 1\.5 s; held open by: .*Timeout/);
    assert.match(said, /the next file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a connection to anything but loopback is refused, makes the process exit non-zero, and loopback, and a name a test pins to loopback with its own lookup, still work", async () => {
  const server = createServer((socket) => socket.end("hi"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { status, stderr, out } = underSandbox(
      `import net from "node:net"; import http from "node:http"; import dgram from "node:dgram";
       const attempt = (fn) => new Promise((resolve) => { try { fn(resolve); } catch (e) { resolve({ threw: e.code ?? e.message }); } });
       const tcp = (host, port) => attempt((done) => { const s = net.connect(port, host); s.on("connect", () => { s.destroy(); done({ connected: true }); }); s.on("error", (e) => done({ error: e.code })); });
       const tcp2 = (host, port, address) => attempt((done) => { const s = net.connect({ host, port, lookup: (name, o, cb) => (o.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4)) }); s.on("connect", () => { s.destroy(); done({ connected: true }); }); s.on("error", (e) => done({ error: e.code })); });
       const results = {
         loopback: await tcp("127.0.0.1", ${server.address().port}),
         ip: await tcp("192.0.2.1", 80),
         name: await tcp("example.test", 443),
         http: await attempt((done) => http.get("http://198.51.100.7/").on("error", (e) => done({ error: e.code }))),
         fetch: await fetch("https://example.test/").then(() => "answered", (e) => String(e.cause?.code ?? e.code)),
         pinnedToLoopback: await tcp2("pinned.example.test", ${server.address().port}, "127.0.0.1"),
         pinnedElsewhere: await tcp2("elsewhere.example.test", 80, "192.0.2.1"),
         udp: await attempt((done) => dgram.createSocket("udp4").send("x", 53, "192.0.2.1", (e) => done({ error: e?.code }))),
       };
       console.log(JSON.stringify(results));`,
    );
    assert.deepEqual(out.loopback, { connected: true });
    assert.deepEqual(out.pinnedToLoopback, { connected: true });
    for (const key of ["ip", "name", "http", "udp", "pinnedElsewhere"]) assert.deepEqual(out[key], { error: "ERR_TEST_SANDBOX_NETWORK" }, key);
    assert.equal(out.fetch, "ERR_TEST_SANDBOX_NETWORK");
    assert.equal(status, 1, "a test that swallows the refusal still fails");
    assert.match(stderr, /refused \d+ connection\(s\) to .*192\.0\.2\.1/);
  } finally {
    server.close();
  }
});

test("a process that never leaves loopback exits clean", () => {
  const { status, out } = underSandbox(`console.log(JSON.stringify({ ok: true }))`);
  assert.equal(status, 0);
  assert.deepEqual(out, { ok: true });
});

test("a missing prerequisite is a skip with its reason on a developer machine and a failure in CI", () => {
  assert.equal(needs("a thing", true, {}), false);
  assert.equal(needs("a thing", () => true, { CI: "true" }), false);
  assert.match(needs("a thing", false, {}), /missing prerequisite: a thing/);
  assert.match(needs("a thing", () => false, { CI: "0" }), /missing prerequisite: a thing/, "CI=0 is not CI");
  assert.throws(() => needs("a thing", false, { CI: "true" }), /missing prerequisite in CI: a thing/);
  assert.throws(() => needsBinary("no-such-binary-xyz", { CI: "1", PATH: process.env.PATH }), /no-such-binary-xyz on PATH/);
  assert.equal(needsBinary("node", { CI: "1", PATH: dirname(process.execPath) }), false);
  assert.equal(hasBinary("no-such-binary-xyz"), false);
  assert.equal(inCi({ CI: "false" }), false);
  assert.equal(inCi({ CI: "true" }), true);
});

test("an opt-in tier is off with its reason until named, in CI too", () => {
  assert.match(optIn("VERA_REAL_OMP", "the omp binary", { CI: "true" }), /opt-in tier, off: set VERA_REAL_OMP/);
  assert.equal(optIn("VERA_REAL_OMP", "the omp binary", { VERA_REAL_OMP: "/usr/bin/omp" }), false);
});

test("the test script of the repo runs through the preload", () => {
  const pkg = JSON.parse(readFileSync(join(HERE, "..", "..", "package.json"), "utf8"));
  assert.match(pkg.scripts.test, /--import \.\/deploy\/test-sandbox\/setup\.mjs/);
});
