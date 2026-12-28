// The preload of the host test suite: `node --import ./deploy/test-sandbox/setup.mjs --test ...` (`pnpm test`, and the CI step that
// runs the host tests). A test is about this repo's code, so it must not read or write the machine it runs on and must not reach
// the network. This file gives every test process:
//
//   - a home of its own: HOME, TMPDIR, XDG_*, and the roots the product reads from the environment (VERA_CONFIG_HOME,
//     VERA_TENANTS_ROOT, VERA_CLIENTS_DIR) point into one fresh temporary directory, removed when the process ends;
//   - an environment that holds only what a process needs to run (a fixed list, below): no tenant, vault, broker, browser or
//     credential variable of the person running the tests gets through, and no token of a CI job;
//   - a git identity and no system git configuration, so a test that commits does the same on every machine;
//   - a socket layer that refuses a connection to anything but loopback (and a unix socket): TCP and TLS, which carry http, https
//     and fetch, and UDP; a name is let through only by a `lookup` the test supplied, and only when it answers loopback. The refusal is an error on the socket named ERR_TEST_SANDBOX_NETWORK, and the process also exits non-zero,
//     so a test that swallows the error still fails. What a test starts as a child (curl, docker, git) is not behind that guard;
//   - a limit: a test file that is still running after ten minutes (`VERA_TEST_FILE_LIMIT_MS`) says which file it is and what holds it open, and fails. The runner prints files in
//     order and waits for each to exit, so without it one file that never ends stops the report where it is, until the CI job's own limit cancels the run and names nothing.
//     `--test-timeout` does not do this: it limits a test, not the process its file runs in.
//
// Node's test runner starts one process per test file with the parent's `--import`, so each file gets its own directory. A process a
// test starts inherits the directory of its file, and loads this file again through NODE_OPTIONS only to install the socket guard.
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

const DIR_VAR = "VERA_TEST_SANDBOX";
const OWNER_VAR = "VERA_TEST_SANDBOX_OWNER"; // the pid of the process that made the directory
const SCOPE_VAR = "VERA_TEST_SANDBOX_SCOPE"; // that process's NODE_TEST_CONTEXT: empty for a test runner, set for a test file

/** What survives from the caller's environment. Everything else is dropped. */
const KEEP = new Set([
  "PATH", "LANG", "LANGUAGE", "TZ", "TERM", "NO_COLOR", "FORCE_COLOR", "CI", "USER", "LOGNAME", "SHELL",
  // node's own: the runner marks its file processes, and a preload or coverage run is carried through NODE_OPTIONS.
  "NODE_OPTIONS", "NODE_TEST_CONTEXT", "NODE_V8_COVERAGE", "NODE_NO_WARNINGS", "NODE_DISABLE_COLORS",
  // the container engine a test that needs one talks to; its credentials were in the home that is no longer there.
  "DOCKER_HOST",
  // the reach tracer (`deploy/ci/host-trace.mjs`) names its output directory and unit here.
  "TRACE_DIR", "TRACE_UNIT",
  // the real binaries the opt-in tests drive, named by the person who opted in (`prerequisites.mjs`).
  "CHROME_BIN", "CHROME_DEVTOOLS_MCP", "VERA_REAL_OMP",
]);
const keepsVariable = (name) => KEEP.has(name) || name.startsWith("LC_") || name.startsWith("VERA_TEST_");

const loopbackHost = (host) => {
  if (host == null || host === "") return true; // net's own default is localhost
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  switch (net.isIP(h)) {
    case 4:
      return h.startsWith("127.") || h === "0.0.0.0";
    case 6:
      return h === "::1" || h === "::" || h.startsWith("::ffff:127.");
    default:
      return false; // a name that is not localhost resolves through the network
  }
};

function createSandbox() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "vera-test-"));
  const home = path.join(dir, "home");
  const tmp = path.join(dir, "tmp");
  const runtime = path.join(dir, "runtime");
  for (const d of [home, tmp, path.join(home, ".cache", "tmp"), path.join(home, ".config"), path.join(home, ".local", "share"), path.join(home, ".local", "state")]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.test\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n");
  const configHome = path.join(home, ".config", "vera");

  for (const name of Object.keys(process.env)) if (!keepsVariable(name)) delete process.env[name];
  Object.assign(process.env, {
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_RUNTIME_DIR: runtime,
    VERA_CONFIG_HOME: configHome,
    VERA_TENANTS_ROOT: path.join(configHome, "tenants"),
    VERA_CLIENTS_DIR: path.join(configHome, "credentials"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    [DIR_VAR]: dir,
    [OWNER_VAR]: String(process.pid),
    [SCOPE_VAR]: process.env.NODE_TEST_CONTEXT ?? "",
  });
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
}

// One directory per test file. The runner makes one, and each test file process it starts (its direct child, which the runner marks with
// NODE_TEST_CONTEXT) makes its own. Any other process shares the directory it inherits, whatever it does to its environment.
const existing = process.env[DIR_VAR];
const isFileOfRunner = Number(process.env[OWNER_VAR]) === process.ppid && process.env[SCOPE_VAR] === "" && Boolean(process.env.NODE_TEST_CONTEXT);
if (!existing || !fs.existsSync(existing) || isFileOfRunner) createSandbox();

/** How long after the limit the process is killed when its main thread cannot say anything itself. */
const BLOCKED_GRACE_MS = 30_000;

function limitTheFile() {
  const limit = Number(process.env.VERA_TEST_FILE_LIMIT_MS) || 600_000;
  const file = path.relative(process.cwd(), process.argv[1] ?? "");
  const late = `host test sandbox: ${file} is still running after ${limit / 1000} s`;
  setTimeout(() => {
    fs.writeSync(2, `${late}; held open by: ${process.getActiveResourcesInfo().join(", ") || "nothing the loop knows of"}\n`);
    process.exit(1);
  }, limit).unref();
  // A main thread stuck in a synchronous call never runs that timer: a thread of its own ends the process a little later.
  new Worker(
    `const { workerData } = require("node:worker_threads");
     setTimeout(() => { require("node:fs").writeSync(2, workerData.text); process.kill(process.pid, "SIGKILL"); }, workerData.after);`,
    { eval: true, execArgv: [], workerData: { after: limit + BLOCKED_GRACE_MS, text: `${late}, its main thread blocked\n` } },
  ).unref();
}
// A test file the runner started, not what that file starts in turn (those share its sandbox and are its own to end).
if (process.env.NODE_TEST_CONTEXT && Number(process.env[OWNER_VAR]) === process.pid) limitTheFile();

const refused = [];
const refusal = (host, port) => {
  const target = `${host ?? "localhost"}${port == null ? "" : `:${port}`}`;
  refused.push(target);
  return Object.assign(new Error(`the host test sandbox refuses a connection to ${target}: tests reach loopback only (deploy/test-sandbox/setup.mjs)`), { code: "ERR_TEST_SANDBOX_NETWORK" });
};
process.on("exit", () => {
  if (refused.length === 0) return;
  process.stderr.write(`host test sandbox: refused ${refused.length} connection(s) to ${[...new Set(refused)].join(", ")}\n`);
  process.exitCode = 1;
});

/** A lookup that asks `lookup` and refuses an answer that leaves loopback: a name a test pins to a server of its own is allowed, a name that resolves elsewhere is not. */
const guardedLookup = (lookup, port) => (name, opts, callback) => {
  if (typeof opts === "function") [opts, callback] = [{}, opts];
  lookup(name, opts, (error, address, family) => {
    if (error) return callback(error);
    const answers = Array.isArray(address) ? address : [{ address, family }];
    const outside = answers.find((answer) => !loopbackHost(answer.address));
    return outside ? callback(refusal(`${name} (${outside.address})`, port)) : callback(null, address, family);
  });
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  // `net.connect` hands `connect` the arguments it already normalized: an array whose first item is the options.
  const normalized = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const options = normalized[0];
  if (options.path != null || loopbackHost(options.host)) return Reflect.apply(connect, this, args);
  // A name that is not localhost resolves through the network, which a test does not have: it is allowed only through a lookup the test supplied, whose answers are checked.
  if (net.isIP(options.host) || typeof options.lookup !== "function") {
    const error = refusal(options.host, options.port);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  const guarded = [{ ...options, lookup: guardedLookup(options.lookup, options.port) }, normalized[1]];
  for (const symbol of Object.getOwnPropertySymbols(normalized)) guarded[symbol] = normalized[symbol];
  return Reflect.apply(connect, this, [guarded]);
};

const datagramTarget = (args) => {
  const rest = args.filter((a) => typeof a !== "function");
  const last = rest[rest.length - 1];
  return typeof last === "string" ? last : undefined; // a number last is a port: the default address is localhost
};
for (const method of ["send", "connect"]) {
  const real = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function guardedDatagram(...args) {
    // send(msg, [offset, length,] [port [, address]] [, cb]) and connect(port [, address] [, cb]): the address is the last string after the message.
    const host = datagramTarget(method === "send" ? args.slice(1) : args);
    if (host !== undefined && !loopbackHost(host)) {
      const error = refusal(host);
      const callback = args.find((a) => typeof a === "function");
      process.nextTick(() => (callback ? callback(error) : this.emit("error", error)));
      return undefined;
    }
    return Reflect.apply(real, this, args);
  };
}
