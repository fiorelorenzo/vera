// Connecting against a fake relay (an in-process HTTP server): what the client asks, what it prints, how it waits, and what it does when
// the head refuses, expires or cannot be reached. And `connect.sh`, the installer, run for real under a temporary HOME with a fake `curl`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_VERSION, bigCode, connect, detectAgents, disconnect, makeContext } from "./vera.mjs";
import { KEY, KEY2, TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { needs } from "../deploy/test-sandbox/prerequisites.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

async function withRelay(fn, options) {
  const t = tempHome();
  const relay = await fakeRelay(options);
  try {
    await fn({ t, relay });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("the code is drawn in large letters, then plainly", () => {
  const lines = bigCode("ABCD-2345");
  assert.equal(lines.length, 7);
  assert.equal(lines.at(-1), "  ABCD-2345");
  assert.match(lines[0], /^ {2} ███ {2}/);
  assert.ok(lines.slice(0, 5).every((l) => l.length === lines[0].length));
});

test("omp is the only agent looked for, with its version when the binary answers in time", async () => {
  const t = tempHome();
  try {
    put(t.root, "bin/omp", "#!/bin/sh\necho omp/19.0.1\n", 0o755);
    put(t.root, "bin/claude", "#!/bin/sh\necho '2.1.329 (Claude Code)'\n", 0o755);
    mkdirSync(join(t.home, ".codex"));
    const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(t.bin) });
    const found = detectAgents(ctx);
    assert.deepEqual(found.map(({ name, version }) => ({ name, version })), [{ name: "omp", version: "19.0.1" }], "Claude Code and Codex are on this machine and are not looked for");

    // A binary that does not answer within 3 seconds is present without a version, and does not hold the connection up.
    put(t.root, "bin/omp", "#!/bin/sh\nsleep 20\n", 0o755);
    const real = makeContext({ home: t.home, env: { PATH: t.bin } });
    const started = Date.now();
    const slow = detectAgents(real).find((a) => a.name === "omp");
    assert.equal(slow.version, undefined);
    assert.ok(Date.now() - started < 8000);
  } finally {
    t.cleanup();
  }
});

test("it asks to pair with the ticket and what it found, prints the code and where to approve it, and polls every 2 seconds", async () => {
  await withRelay(async ({ t, relay }) => {
    put(t.root, "bin/omp", "#!/bin/sh\necho omp/19.0.1\n", 0o755);
    const sleeps = [];
    const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(t.bin) });
    ctx.sleep = async (ms) => sleeps.push(ms);
    await connect(ctx, { origin: `${relay.origin}/`, ticket: TICKET, name: "Work laptop" });
    const pair = relay.state.requests.find((r) => r.url.endsWith("/pair"));
    assert.equal(pair.body.ticket, TICKET);
    assert.equal(pair.body.hostname, "Work laptop");
    assert.match(pair.body.os, /^linux /);
    assert.deepEqual(pair.body.agents, [{ name: "omp", version: "19.0.1" }]);
    assert.equal(pair.headers.authorization, undefined);
    const printed = ctx.lines.join("\n");
    assert.match(printed, /ABCD-2345/);
    assert.match(printed, /█/);
    assert.match(printed, new RegExp(`Open ${relay.origin.replace(/[.]/g, "\\.")}/connections\\?tab=machines to approve it`));
    assert.deepEqual(sleeps, [2000, 2000], "one pending poll, then the approval");
    assert.equal(relay.state.requests.filter((r) => r.url.endsWith("/pair/poll")).length, 2);
    const stored = JSON.parse(readFileSync(join(t.home, ".config/vera/machine.json"), "utf8"));
    assert.deepEqual({ origin: stored.origin, machineId: stored.machineId, key: stored.key }, { origin: relay.origin, machineId: "desk", key: KEY });
    assert.ok(!printed.includes(KEY), "the key is never printed");
  });
});

test("a ticket that is spent or expired, a refusal and a request nobody approves each end with a sentence and no key on disk", async () => {
  await withRelay(async ({ t, relay }) => {
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    await assert.rejects(connect(ctx, { origin: relay.origin, ticket: `vt_${"9".repeat(64)}` }), /expired or was already used/);
    assert.ok(!existsSync(join(t.home, ".local")), "a connection that failed leaves none of the directories it made for its lock");
    await assert.rejects(connect(ctx, { origin: relay.origin, ticket: "nope" }), /--ticket/);
    await assert.rejects(connect(ctx, { origin: "ftp://x", ticket: TICKET }), /--origin/);
    relay.state.refuse = true;
    await assert.rejects(connect(ctx, { origin: relay.origin, ticket: TICKET }), /refused in Vera/);
    assert.ok(!existsSync(join(t.home, ".config")));
    relay.state.refuse = false;
    relay.state.pollsLeft = Infinity;
    let clock = 0;
    const patient = makeContext({ home: t.home, env: { PATH: t.bin }, run: makeRun(), sleep: async (ms) => { clock += ms; }, now: () => clock, out: () => {} });
    await assert.rejects(connect(patient, { origin: relay.origin, ticket: TICKET }), /within 10 minutes/);
    assert.equal(clock, 10 * 60 * 1000);
    assert.ok(!existsSync(join(t.home, ".config")));
  });
});

test("connecting again on a connected machine removes the old setup first", async () => {
  await withRelay(async ({ t, relay }) => {
    mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    const before = snapshot(t.home);
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const once = snapshot(t.home);
    relay.state.pollsLeft = 1;
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.match(ctx.lines.join("\n"), /connected before: removing that first/);
    // machine.json holds a rotation token of its own at each pairing.
    const normal = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.endsWith("state.json") && !k.endsWith("machine.json") && !k.includes("/tree.") && !k.endsWith("/current")));
    assert.deepEqual(normal(snapshot(t.home)), normal(once));
    await disconnect(ctx, { local: true });
    assert.deepEqual(snapshot(t.home), before);
  });
});

test("an installation that keeps no skills still connects the machine and sets up its agents", async () => {
  await withRelay(async ({ t, relay }) => {
    mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    relay.state.noLibrary = true;
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.match(ctx.lines.join("\n"), /keeps no skills or rules/);
    assert.equal(JSON.parse(readFileSync(join(t.home, ".local/share/vera/manifest.json"), "utf8")).entries.some((entry) => entry.agent === "omp"), true, "the agent was set up after the sync");
  });
});

test("connecting again keeps the wrapper and the client connect.sh just wrote, and revokes the old key", async () => {
  await withRelay(async ({ t, relay }) => {
    mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    // What connect.sh leaves: the client and the wrapper that runs it.
    put(t.home, ".local/share/vera/vera.mjs", "// the client\n");
    put(t.home, ".local/bin/vera", '#!/bin/sh\nexec "/usr/bin/node" "$HOME/.local/share/vera/vera.mjs" "$@"\n', 0o755);
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    relay.state.pollsLeft = 1;
    relay.state.nextKey = KEY2;
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    assert.equal(readFileSync(join(t.home, ".local/share/vera/vera.mjs"), "utf8"), "// the client\n", "the client is still there to run");
    assert.match(readFileSync(join(t.home, ".local/bin/vera"), "utf8"), /vera\.mjs/);
    assert.ok(lstatSync(join(t.home, ".local/bin/vera")).mode & 0o111);
    assert.ok(!relay.state.keys.has(KEY), "the old key was revoked at the relay");
    assert.ok(relay.state.keys.has(KEY2));
    assert.equal(JSON.parse(readFileSync(join(t.home, ".config/vera/machine.json"), "utf8")).key, KEY2);
    // Only disconnect removes them.
    await disconnect(ctx, {});
    assert.ok(!existsSync(join(t.home, ".local/bin/vera")));
    assert.ok(!existsSync(join(t.home, ".local/share/vera")));
  });
});

test("disconnect tells Vera first, and when Vera cannot be reached it removes nothing and says how to clean up locally", async () => {
  await withRelay(async ({ t, relay }) => {
    mkdirSync(join(t.home, ".omp/agent"), { recursive: true });
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const settled = snapshot(t.home);
    await relay.close();
    await assert.rejects(disconnect(ctx, {}), /Nothing was removed.*--local/s);
    assert.deepEqual(snapshot(t.home), settled);
    await disconnect(ctx, { local: true });
    assert.ok(!existsSync(join(t.home, ".config/vera")));
    assert.ok(!existsSync(join(t.home, ".local/share/vera")));
    relay.close = async () => {};
  });
});

// ----- connect.sh ---------------------------------------------------------------------------------------------------------------

const skipAsRoot = needs("a user other than root: the script's permission checks mean nothing to root", () => process.getuid?.() !== 0);

/** Runs the script without blocking this process: the fake relay answers from it. */
function runScript(t, args, { env = {}, path = [t.bin, "/usr/bin", "/bin"] } = {}) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", [join(HERE, "connect.sh"), ...args], { env: { HOME: t.home, PATH: path.join(":"), VERA_ORIGIN: "http://127.0.0.1:1", ...env } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill(), 60000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

test("connect.sh refuses a missing ticket, an origin it was not given and a Node older than 20", { skip: skipAsRoot }, async () => {
  const t = tempHome();
  try {
    assert.match((await runScript(t, [])).out, /Missing or malformed ticket/);
    const unknown = await runScript(t, [TICKET], { env: { VERA_ORIGIN: "" } });
    assert.equal(unknown.status, 1);
    assert.match(unknown.out, /does not know which Vera/);
    put(t.root, "bin/node", '#!/bin/sh\ncase "$1" in -p) echo 18 ;; --version) echo v18.19.0 ;; esac\n', 0o755);
    const old = await runScript(t, [TICKET]);
    assert.equal(old.status, 1);
    assert.match(old.out, /Vera needs Node 20 or newer, and this machine has v18\.19\.0/);
    assert.ok(!existsSync(join(t.home, ".local")), "nothing was installed");
    mkdirSync(join(t.root, "tools"));
    for (const tool of ["id", "mkdir", "mv", "chmod", "rm", "printf"]) symlinkSync(["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p)), join(t.root, "tools", tool));
    const none = await runScript(t, [TICKET], { path: [join(t.root, "tools")] });
    assert.match(none.out, /node was not found/);
  } finally {
    t.cleanup();
  }
});

test("connect.sh installs the client and a two-line wrapper, and starts the pairing against the head's origin", { skip: skipAsRoot }, async () => {
  const t = tempHome();
  const relay = await fakeRelay({ polls: 0 });
  try {
    // A `curl` that serves the repo's client, a `node` that is this one, and a `systemctl` that says there is no user session.
    put(t.root, "bin/curl", `#!/bin/sh\nARGS="$*"\nwhile [ $# -gt 0 ]; do case "$1" in -o) shift; out="$1" ;; http*) url="$1" ;; esac; shift; done\necho "$url" >> '${t.root}/curl.log'\necho "$ARGS" >> '${t.root}/curl.args'\ncp '${join(HERE, "vera.mjs")}' "$out"\n`, 0o755);
    put(t.root, "bin/systemctl", "#!/bin/sh\nexit 1\n", 0o755);
    const node = process.execPath;
    mkdirSync(join(t.root, "nodebin"));
    writeFileSync(join(t.root, "nodebin/node"), `#!/bin/sh\nexec '${node}' "$@"\n`, { mode: 0o755 });
    const run = await runScript(t, [TICKET], { env: { VERA_ORIGIN: relay.origin }, path: [t.bin, join(t.root, "nodebin"), "/usr/bin", "/bin"] });
    assert.equal(run.status, 0, run.out);
    assert.match(readFileSync(join(t.root, "curl.log"), "utf8"), new RegExp(`${relay.origin}/connect/vera\\.mjs`));
    const wrapper = readFileSync(join(t.home, ".local/bin/vera"), "utf8");
    assert.equal(wrapper.trimEnd().split("\n").length, 2);
    assert.match(wrapper, /^#!\/bin\/sh\nexec ".*node" "\$HOME\/\.local\/share\/vera\/vera\.mjs" "\$@"\n$/);
    assert.equal(lstatSync(join(t.home, ".local/bin/vera")).mode & 0o111, 0o111);
    assert.equal(readFileSync(join(t.home, ".local/share/vera/vera.mjs"), "utf8"), readFileSync(join(HERE, "vera.mjs"), "utf8"));
    assert.match(run.out, /ABCD-2345/);
    assert.match(run.out, /Approved\. This machine is "desk"/);
    assert.equal(JSON.parse(readFileSync(join(t.home, ".config/vera/machine.json"), "utf8")).key, KEY);
    assert.ok(readFileSync(join(t.root, "curl.log"), "utf8").trim().split("\n").length === 1);

    // And the installed command disconnects it, removing itself and its wrapper.
    const gone = await new Promise((resolve) => {
      const child = spawn(join(t.home, ".local/bin/vera"), ["disconnect"], { env: { HOME: t.home, PATH: `${t.bin}:/usr/bin:/bin` } });
      let out = "";
      child.stderr.on("data", (c) => (out += c));
      child.on("close", (status) => resolve({ status, stderr: out }));
    });
    assert.equal(gone.status, 0, gone.stderr);
    assert.ok(!existsSync(join(t.home, ".local/bin/vera")));
    assert.ok(!existsSync(join(t.home, ".local/share/vera")));
    assert.ok(!existsSync(join(t.home, ".config/vera")));
  } finally {
    await relay.close();
    t.cleanup();
  }
});

test("connect.sh takes the client over https only (http only for an http origin), follows no redirect, and runs only once it was downloaded whole", { skip: skipAsRoot }, async () => {
  const lines = readFileSync(join(HERE, "connect.sh"), "utf8").split("\n");
  const t = tempHome();
  try {
    const nodeDir = join(t.root, "nodebin");
    mkdirSync(nodeDir);
    writeFileSync(join(nodeDir, "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    const path = [t.bin, nodeDir, "/usr/bin", "/bin"];
    // A download that is cut anywhere short of the last line (`main "$@"`), piped into sh the way the documented one-liner does, runs nothing: it fetches nothing and installs nothing.
    put(t.root, "bin/curl", `#!/bin/sh\necho "$@" >> '${t.root}/cut.args'\nexit 22\n`, 0o755);
    for (const keep of [5, Math.floor(lines.length / 2), lines.length - 4, lines.length - 3, lines.length - 2]) {
      const cut = spawnSync("/bin/sh", ["-s", "--", TICKET], { input: lines.slice(0, keep).join("\n"), encoding: "utf8", env: { HOME: t.home, PATH: path.join(":"), VERA_ORIGIN: "https://vera.example.test" } });
      assert.ok(!existsSync(join(t.root, "cut.args")), `a download cut after ${keep} of ${lines.length} lines ran curl: ${cut.stderr}`);
      assert.ok(!existsSync(join(t.home, ".local")), `a download cut after ${keep} lines installed something`);
    }
    // The control: the whole script does start its download, so the checks above can tell.
    spawnSync("/bin/sh", ["-s", "--", TICKET], { input: lines.join("\n"), encoding: "utf8", env: { HOME: t.home, PATH: path.join(":"), VERA_ORIGIN: "https://vera.example.test" } });
    assert.ok(existsSync(join(t.root, "cut.args")), "the whole script fetches the client");
    rmSync(join(t.root, "cut.args"));
    put(t.root, "bin/curl", `#!/bin/sh\necho "$@" >> '${t.root}/curl.args'\nexit 22\n`, 0o755);
    await runScript(t, [TICKET], { env: { VERA_ORIGIN: "https://vera.example.test" }, path });
    await runScript(t, [TICKET], { env: { VERA_ORIGIN: "http://127.0.0.1:9" }, path });
    const [secure, local] = readFileSync(join(t.root, "curl.args"), "utf8").trim().split("\n");
    assert.match(secure, /--proto =https /);
    assert.match(secure, /--max-redirs 0 /);
    assert.match(secure, /https:\/\/vera\.example\.test\/connect\/vera\.mjs/);
    assert.match(local, /--proto =http /);
    assert.ok(!existsSync(join(t.home, ".local/bin/vera")), "nothing was installed from a failed download");
  } finally {
    t.cleanup();
  }
});

test("the client's version is the package's", () => {
  const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));
  assert.equal(CLIENT_VERSION, pkg.version);
});
