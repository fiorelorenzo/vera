// The keys a machine reads through the head: `vera secret list|get|run|file|set` and `vera env with`. Everything runs against a temporary HOME and a
// fake head. A key's value is invented per run and must never reach an error line, a listing or a file the person did not ask for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, envNameOf, main, parseEnv, secretCommand, envCommand } from "./vera.mjs";
import { KEY, TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const VALUE = `kv-${randomBytes(6).toString("hex")}-never-shown`;
const ENV_TEXT = `# the app\nALPHA=${VALUE}-a\nexport BETA="${VALUE}-b"\nGAMMA='${VALUE}-c'\n`;
const SECRETS = () => ({
  "linear-vortex": { type: "token", note: "Linear API key, Vortex Labs workspace", value: VALUE },
  "pitchbox-env": { type: "env", path: "~/projects/pitchbox/.env", note: "pitchbox .env", value: ENV_TEXT.trimEnd() },
  "no-path-env": { type: "env", path: null, value: "A=1" },
  "outside-env": { type: "env", path: "/tmp/outside.env", value: "A=1" },
});

/** A connected machine (its config is the one `vera connect` writes), a fake head that grants some keys, and a context whose standard streams are arrays. */
async function withKeys(fn, { secrets = SECRETS() } = {}) {
  const t = tempHome();
  const relay = await fakeRelay();
  relay.state.secrets = secrets;
  put(t.home, ".config/vera/machine.json", `${JSON.stringify({ origin: relay.origin, machineId: "desk", key: KEY, receives: { memory: true } })}\n`, 0o600);
  mkdirSync(join(t.home, "projects/pitchbox"), { recursive: true });
  const ctx = makeTestContext({ home: t.home, bin: t.bin, env: { PATH: `${dirname(NODE)}:/usr/bin:/bin` } });
  const io = { stdout: [], stdin: "", tty: { out: false, in: false } };
  ctx.stdout = (text) => io.stdout.push(text);
  ctx.stdoutIsTTY = () => io.tty.out;
  ctx.stdinIsTTY = () => io.tty.in;
  ctx.readStdin = async () => io.stdin;
  const everything = () => JSON.stringify([ctx.lines, ctx.errLines]);
  try {
    await fn({ t, relay, ctx, io, home: t.home, everything });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

const probeOf = (home) => join(home, "probe.json");
/** A command that writes what it saw to a file outside the key's own path, then exits with `code`. */
const reporter = (home, { code = 0, files = [] } = {}) => [NODE, "-e", `const fs=require("fs");const out={env:process.env};out.files=${JSON.stringify(files)}.map((f)=>{try{const s=fs.statSync(f);return {f,mode:s.mode&0o777,text:fs.readFileSync(f,"utf8")}}catch{return {f,missing:true}}});fs.writeFileSync(${JSON.stringify(probeOf(home))},JSON.stringify(out));process.exit(${code})`];
const probe = (home) => JSON.parse(readFileSync(probeOf(home), "utf8"));

// ---- list and get -----------------------------------------------------------------------------------------------------------

test("secret list prints the names, types and notes this machine is granted, and no value", async () => {
  await withKeys(async ({ ctx, everything }) => {
    assert.equal(await secretCommand(ctx, ["list"]), 0);
    assert.deepEqual(ctx.lines.map((line) => line.split(/\s{2,}/)[0]), ["linear-vortex", "pitchbox-env", "no-path-env", "outside-env"]);
    assert.match(ctx.lines[0], /token\s+Linear API key, Vortex Labs workspace/);
    assert.match(ctx.lines[1], /env\s+pitchbox \.env/);
    assert.ok(!everything().includes(VALUE));
  });
  await withKeys(async ({ ctx }) => {
    assert.equal(await secretCommand(ctx, ["list"]), 0);
    assert.deepEqual(ctx.lines, ["No keys are granted to this machine."]);
  }, { secrets: {} });
});

test("secret get writes the value to standard output and nothing else, for $(...)", async () => {
  await withKeys(async ({ ctx, io, relay, everything }) => {
    assert.equal(await secretCommand(ctx, ["get", "linear-vortex"]), 0);
    assert.deepEqual(io.stdout, [`${VALUE}\n`]);
    assert.deepEqual(ctx.lines, []);
    assert.deepEqual(ctx.errLines, []);
    // The key is read under a lease and the lease is given back; the old read route is not used.
    assert.deepEqual(relay.secretRequests().map((r) => `${r.method} ${r.url.replace("/api/machines/remote", "")}`), ["POST /secrets/linear-vortex/lease", `DELETE /secrets/leases/${relay.state.leases[0].id}`]);
    assert.equal(relay.secretRequests()[0].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(relay.state.leases.map((l) => l.state), ["released"]);
    void everything;
  });
});

test("secret get refuses a terminal unless --show, and asks the head nothing when it refuses", async () => {
  await withKeys(async ({ ctx, io, relay, everything }) => {
    io.tty.out = true;
    assert.equal(await secretCommand(ctx, ["get", "linear-vortex"]), 2);
    assert.deepEqual(io.stdout, []);
    assert.match(ctx.errLines[0], /refusing to print a key to a terminal/);
    assert.equal(relay.secretRequests().length, 0);
    assert.equal(await secretCommand(ctx, ["get", "linear-vortex"], { show: true }), 0);
    assert.deepEqual(io.stdout, [`${VALUE}\n`]);
    assert.ok(!everything().includes(VALUE), "the refusal does not carry the value");
  });
});

test("secret get says what the head said, in a sentence, and never a value", async () => {
  await withKeys(async ({ ctx, relay, everything }) => {
    await assert.rejects(secretCommand(ctx, ["get", "not-granted"]), /No key named "not-granted" is granted to this machine/);
    relay.state.secretRefusals["linear-vortex"] = { status: 409, body: { code: "NOT_SET", message: "this key has no value yet" } };
    await assert.rejects(secretCommand(ctx, ["get", "linear-vortex"]), /The key "linear-vortex" has no value yet/);
    relay.state.secretRefusals["linear-vortex"] = { status: 403, body: { code: "FORBIDDEN", message: "linear is the installation's own" } };
    await assert.rejects(secretCommand(ctx, ["get", "linear-vortex"]), /Vera refused to read linear-vortex\. linear is the installation's own/);
    relay.state.secretRefusals["linear-vortex"] = { status: 502, body: { code: "SECRETS_UNAVAILABLE" } };
    await assert.rejects(secretCommand(ctx, ["get", "linear-vortex"]), /could not read linear-vortex \(502\): SECRETS_UNAVAILABLE/);
    relay.state.secretRefusals["linear-vortex"] = { status: 401, body: { code: "MACHINE_KEY_INVALID" } };
    await assert.rejects(secretCommand(ctx, ["get", "linear-vortex"]), /refused this machine's key/);
    await assert.rejects(secretCommand(ctx, ["get", "Bad_Name"]), /not a key name/);
    assert.ok(!everything().includes(VALUE));
  });
});

test("every key command refuses on a machine that is not connected", async () => {
  const t = tempHome();
  try {
    const ctx = makeTestContext({ home: t.home, bin: t.bin });
    await assert.rejects(secretCommand(ctx, ["list"]), /not connected/);
    await assert.rejects(envCommand(ctx, ["with", "x"], {}, ["true"]), /not connected/);
  } finally {
    t.cleanup();
  }
});

test("usage mistakes are exit 2 with the usage, before any request", async () => {
  await withKeys(async ({ ctx, relay }) => {
    assert.equal(await secretCommand(ctx, ["get"]), 2);
    assert.equal(await secretCommand(ctx, ["get", "a", "b"]), 2);
    assert.equal(await secretCommand(ctx, ["run", "linear-vortex"]), 2);
    assert.equal(await secretCommand(ctx, ["run"], {}, ["true"]), 2);
    assert.equal(await secretCommand(ctx, ["file", "linear-vortex"]), 2);
    assert.equal(await secretCommand(ctx, ["bogus"]), 2);
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, []), 2);
    assert.equal(await envCommand(ctx, ["bogus", "x"], {}, ["true"]), 2);
    assert.equal(relay.secretRequests().length, 0);
    assert.ok(ctx.errLines.some((line) => line.includes("vera secret run <name>... -- <command>")));
  });
});

// ---- run --------------------------------------------------------------------------------------------------------------------

test("secret run gives the child each key as a variable, an env key as its lines, writes nothing to disk and returns the child's code", async () => {
  await withKeys(async ({ ctx, home, everything }) => {
    const before = snapshot(home);
    const code = await secretCommand(ctx, ["run", "linear-vortex", "pitchbox-env"], {}, reporter(home, { code: 7 }));
    assert.equal(code, 7);
    const seen = probe(home);
    assert.equal(seen.env.LINEAR_VORTEX, VALUE);
    assert.equal(seen.env.ALPHA, `${VALUE}-a`);
    assert.equal(seen.env.BETA, `${VALUE}-b`, "export and double quotes are read");
    assert.equal(seen.env.GAMMA, `${VALUE}-c`, "single quotes are read");
    const { ["probe.json"]: wrote, ...rest } = snapshot(home);
    assert.ok(wrote, "the probe is the test's own file");
    assert.deepEqual(rest, before, "the client wrote nothing of its own");
    assert.ok(!everything().includes(VALUE));
  });
});

test("secret run reads every key before it starts anything, so one refusal runs nothing", async () => {
  await withKeys(async ({ ctx, home }) => {
    await assert.rejects(secretCommand(ctx, ["run", "linear-vortex", "not-granted"], {}, reporter(home)), /No key named "not-granted"/);
    assert.equal(existsSync(probeOf(home)), false);
  });
});

test("secret run refuses a key that would set what a child loads or where it looks", async () => {
  await withKeys(async ({ ctx, home }) => {
    for (const line of ["PATH=/tmp/evil", "LD_PRELOAD=/tmp/x.so", "NODE_OPTIONS=--require=/tmp/x.js", "export HOME=/tmp", "GIT_SSH_COMMAND=evil", "PYTHONPATH=/tmp", "JAVA_TOOL_OPTIONS=-javaagent:/tmp/a.jar", "BASH_FUNC_x=1"]) {
      const secrets = { bad: { type: "env", value: `OK=1\n${line}` } };
      await withKeys(async ({ ctx: inner, home: h }) => {
        await assert.rejects(secretCommand(inner, ["run", "bad"], {}, reporter(h)), /which a key may not set/);
        assert.equal(existsSync(probeOf(h)), false);
      }, { secrets });
    }
    void ctx;
    void home;
  });
});

test("a command that does not exist is exit 127 with a sentence, and a signal that ended the child is 128 plus its number", async () => {
  await withKeys(async ({ ctx, home }) => {
    assert.equal(await secretCommand(ctx, ["run", "linear-vortex"], {}, ["vera-no-such-command-xyz"]), 127);
    assert.match(ctx.errLines.at(-1), /could not run vera-no-such-command-xyz: no such command/);
    assert.equal(await secretCommand(ctx, ["run", "linear-vortex"], {}, [NODE, "-e", "process.kill(process.pid, 'SIGTERM')"]), 143);
    void home;
  });
});

test("through main: the command's own flags after -- are its own, and the names are the ones before it", async () => {
  await withKeys(async ({ ctx, home }) => {
    const code = await main(["secret", "run", "linear-vortex", "--", NODE, "-e", `require("fs").writeFileSync(${JSON.stringify(probeOf(home))},JSON.stringify(process.argv.slice(1)))`, "--", "--show", "--force"], ctx);
    assert.equal(code, 0);
    assert.deepEqual(probe(home), ["--show", "--force"]);
  });
});

// ---- file -------------------------------------------------------------------------------------------------------------------

test("secret file writes the value to a file only the person can read, and replaces one", async () => {
  await withKeys(async ({ ctx, home, everything }) => {
    const target = join(home, "projects/tool.key");
    assert.equal(await secretCommand(ctx, ["file", "linear-vortex", target]), 0);
    assert.equal(readFileSync(target, "utf8"), `${VALUE}\n`);
    assert.equal(lstatSync(target).mode & 0o777, 0o600);
    writeFileSync(target, "old", { mode: 0o644 });
    assert.equal(await secretCommand(ctx, ["file", "linear-vortex", "~/projects/tool.key"]), 0);
    assert.equal(readFileSync(target, "utf8"), `${VALUE}\n`);
    assert.equal(lstatSync(target).mode & 0o777, 0o600, "the mode is the key's, not the old file's");
    assert.ok(!everything().includes(VALUE));
    await assert.rejects(secretCommand(ctx, ["file", "linear-vortex", join(home, "no/such/folder/key")]), /does not exist/);
    await assert.rejects(secretCommand(ctx, ["file", "linear-vortex", join(home, "projects")]), /is a folder/);
  });
});

// ---- set --------------------------------------------------------------------------------------------------------------------

test("secret set reads the value from standard input only, sends it in the body and never echoes it", async () => {
  await withKeys(async ({ ctx, io, relay, everything }) => {
    io.stdin = `${VALUE}-new\n`;
    assert.equal(await secretCommand(ctx, ["set", "stripe-pitchbox"], { note: "Stripe test key" }), 0);
    assert.deepEqual(ctx.lines, ["stripe-pitchbox: made and granted to this machine."]);
    assert.deepEqual(relay.state.secretWrites.map((w) => [w.name, w.body]), [["stripe-pitchbox", { value: `${VALUE}-new`, note: "Stripe test key" }]]);
    assert.equal(relay.state.secretWrites[0].headers.authorization, `Bearer ${KEY}`);
    io.stdin = "line one\nline two\n";
    assert.equal(await secretCommand(ctx, ["set", "stripe-pitchbox"], {}), 0);
    assert.equal(ctx.lines.at(-1), "stripe-pitchbox: value replaced.");
    assert.equal(relay.state.secretWrites[1].body.value, "line one\nline two");
    io.stdin = "A=1\nB=2\n";
    assert.equal(await secretCommand(ctx, ["set", "app-env"], { type: "env", path: "~/app/.env" }), 0);
    assert.deepEqual(relay.state.secretWrites[2].body, { value: "A=1\nB=2", type: "env", path: "~/app/.env" });
    assert.ok(!everything().includes(VALUE));
  });
});

test("secret set refuses a terminal on standard input, an empty value, a bad type, a path without env, and a value that is too large, before any request", async () => {
  await withKeys(async ({ ctx, io, relay }) => {
    io.tty.in = true;
    assert.equal(await secretCommand(ctx, ["set", "k"], {}), 2);
    assert.match(ctx.errLines.at(-1), /standard input, never from the command line/);
    io.tty.in = false;
    io.stdin = "  \n";
    assert.equal(await secretCommand(ctx, ["set", "k"], {}), 2);
    io.stdin = "v";
    assert.equal(await secretCommand(ctx, ["set", "k"], { type: "pem" }), 2);
    assert.equal(await secretCommand(ctx, ["set", "k"], { path: "~/x" }), 2);
    io.stdin = "x".repeat(17 * 1024);
    assert.equal(await secretCommand(ctx, ["set", "k"], {}), 2);
    assert.equal(relay.secretRequests().length, 0);
  });
});

test("secret set says what the head refused: not a holder of secrets.write, or a name that exists with another note", async () => {
  await withKeys(async ({ ctx, io, relay, everything }) => {
    io.stdin = VALUE;
    relay.state.secretRefusals.k = { status: 403, body: { code: "FORBIDDEN", message: "this account does not hold secrets.write" } };
    await assert.rejects(secretCommand(ctx, ["set", "k"], {}), /Vera refused to set k\. this account does not hold secrets\.write/);
    relay.state.secretRefusals.k = { status: 409, body: { code: "CONFLICT", message: "this name exists" } };
    await assert.rejects(secretCommand(ctx, ["set", "k"], { note: "x" }), /Vera refused to set k\. this name exists/);
    assert.ok(!everything().includes(VALUE));
  });
});

// ---- env with ---------------------------------------------------------------------------------------------------------------

test("env with writes the .env for the time of the command, 0600, and removes it after", async () => {
  await withKeys(async ({ ctx, home, everything }) => {
    const target = join(home, "projects/pitchbox/.env");
    const code = await envCommand(ctx, ["with", "pitchbox-env"], {}, reporter(home, { code: 0, files: [target] }));
    assert.equal(code, 0);
    const [seen] = probe(home).files;
    assert.equal(seen.mode, 0o600);
    assert.equal(seen.text, `${ENV_TEXT.trimEnd()}\n`);
    assert.equal(existsSync(target), false, "removed when the command ended");
    assert.equal(readdirSync(join(home, "projects/pitchbox")).length, 0, "no temp file is left beside it");
    assert.ok(!everything().includes(VALUE));
  });
});


test("env with removes the file when the command fails, cannot start, or its exit code is the command's own", async () => {
  await withKeys(async ({ ctx, home }) => {
    const target = join(home, "projects/pitchbox/.env");
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, reporter(home, { code: 3, files: [target] })), 3);
    assert.equal(probe(home).files[0].text, `${ENV_TEXT.trimEnd()}\n`);
    assert.equal(existsSync(target), false);
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, ["vera-no-such-command-xyz"]), 127);
    assert.equal(existsSync(target), false);
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, [NODE, "-e", "process.kill(process.pid, 'SIGKILL')"]), 137);
    assert.equal(existsSync(target), false);
  });
});

test("env with refuses a file that is not Vera's, takes over its own leftover, and replaces another only with --force", async () => {
  await withKeys(async ({ ctx, home }) => {
    const target = join(home, "projects/pitchbox/.env");
    writeFileSync(target, "MINE=1\n");
    await assert.rejects(envCommand(ctx, ["with", "pitchbox-env"], {}, reporter(home)), /already exists and is not what Vera holds/);
    assert.equal(readFileSync(target, "utf8"), "MINE=1\n", "the person's file is untouched");
    assert.equal(existsSync(probeOf(home)), false, "and nothing ran");
    // What a run killed without a chance to clean up left: the same text, taken over.
    writeFileSync(target, `${ENV_TEXT.trimEnd()}\n`, { mode: 0o600 });
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, reporter(home)), 0);
    assert.equal(existsSync(target), false);
    writeFileSync(target, "MINE=1\n");
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], { force: true }, reporter(home, { files: [target] })), 0);
    assert.equal(probe(home).files[0].text, `${ENV_TEXT.trimEnd()}\n`);
    assert.equal(existsSync(target), false);
  });
});

test("env with writes only an env file, and only where the folder really is inside the home folder, even through a link", async () => {
  const secrets = {
    "dot-profile": { type: "env", path: "~/projects/pitchbox/.profile", value: "A=1" },
    "env-local": { type: "env", path: "~/projects/pitchbox/.env.local", value: "A=1" },
    "through-link": { type: "env", path: "~/projects/linked/.env", value: "A=1" },
    "relative-path": { type: "env", path: "projects/pitchbox/.env", value: "A=1" },
  };
  await withKeys(async ({ ctx, home, t }) => {
    await assert.rejects(envCommand(ctx, ["with", "dot-profile"], {}, reporter(home)), /is not an env file/);
    assert.equal(existsSync(join(home, "projects/pitchbox/.profile")), false);
    await assert.rejects(envCommand(ctx, ["with", "relative-path"], {}, reporter(home)), /not absolute/);
    // A folder inside home that is a link to somewhere outside it: the write would leave the home folder.
    const outside = join(t.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(home, "projects/linked"));
    await assert.rejects(envCommand(ctx, ["with", "through-link"], {}, reporter(home)), /outside your home folder/);
    assert.equal(existsSync(join(outside, ".env")), false);
    assert.equal(existsSync(probeOf(home)), false);
    assert.equal(await envCommand(ctx, ["with", "env-local"], {}, reporter(home, { files: [join(home, "projects/pitchbox/.env.local")] })), 0);
    assert.equal(probe(home).files[0].text, "A=1\n");
  }, { secrets });
});

test("env with refuses a key that is not an env key, has no path, or points outside the home folder or at a link, and writes nothing", async () => {
  await withKeys(async ({ ctx, home }) => {
    await assert.rejects(envCommand(ctx, ["with", "linear-vortex"], {}, reporter(home)), /is not an env key/);
    await assert.rejects(envCommand(ctx, ["with", "no-path-env"], {}, reporter(home)), /has no path set/);
    await assert.rejects(envCommand(ctx, ["with", "outside-env"], {}, reporter(home)), /outside your home folder/);
    assert.equal(existsSync("/tmp/outside.env"), false);
    const target = join(home, "projects/pitchbox/.env");
    writeFileSync(join(home, "elsewhere"), "x");
    symlinkSync(join(home, "elsewhere"), target);
    await assert.rejects(envCommand(ctx, ["with", "pitchbox-env"], {}, reporter(home)), /not a plain file/);
    assert.equal(readFileSync(join(home, "elsewhere"), "utf8"), "x");
    assert.equal(existsSync(probeOf(home)), false);
  });
});

/** The real client as a child process, so a signal reaches it as it would from a terminal or a service manager. */
async function signalled(signal) {
  const t = tempHome();
  const relay = await fakeRelay();
  relay.state.secrets = SECRETS();
  put(t.home, ".config/vera/machine.json", `${JSON.stringify({ origin: relay.origin, machineId: "desk", key: KEY, receives: { memory: true } })}\n`, 0o600);
  mkdirSync(join(t.home, "projects/pitchbox"), { recursive: true });
  const target = join(t.home, "projects/pitchbox/.env");
  const started = join(t.home, "started");
  try {
    const child = spawn(NODE, [join(HERE, "vera.mjs"), "env", "with", "pitchbox-env", "--", NODE, "-e", `require("fs").writeFileSync(${JSON.stringify(started)},"1");setInterval(()=>{},1000)`], {
      env: { HOME: t.home, PATH: `${dirname(NODE)}:/usr/bin:/bin` },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
    const give = Date.now() + 15000;
    while (!existsSync(started) && Date.now() < give) await new Promise((resolve) => setTimeout(resolve, 20));
    const during = { file: existsSync(target), mode: existsSync(target) ? lstatSync(target).mode & 0o777 : null, text: existsSync(target) ? readFileSync(target, "utf8") : null };
    child.kill(signal);
    const result = await exited;
    return { during, result, after: existsSync(target), stderr };
  } finally {
    await relay.close();
    t.cleanup();
  }
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
  test(`env with removes the file when the client gets ${signal}, and the child ends with it`, async () => {
    const { during, result, after, stderr } = await signalled(signal);
    assert.equal(during.file, true, "the file was there while the command ran");
    assert.equal(during.mode, 0o600);
    assert.match(during.text, new RegExp(`ALPHA=${VALUE}-a`));
    assert.equal(after, false, `the file is gone after ${signal}`);
    assert.equal(result.code, 128 + { SIGTERM: 15, SIGINT: 2, SIGHUP: 1, SIGQUIT: 3 }[signal], stderr);
    assert.ok(!stderr.includes(VALUE));
  });
}

// ---- the pieces ---------------------------------------------------------------------------------------------------------------

test("an env value is read as dotenv lines, with comments and odd lines left out, and a plain key's variable is its upper-cased name", () => {
  const { vars, skipped } = parseEnv('# c\n\nA=1\nexport B = two words \nC="x\\ny"\nD=\'q "r"\'\nnot a pair\n1BAD=2\nE=a=b\n');
  assert.deepEqual(vars, { A: "1", B: "two words", C: "x\ny", D: 'q "r"', E: "a=b" });
  assert.equal(skipped, 2);
  assert.equal(envNameOf("linear-vortex"), "LINEAR_VORTEX");
  assert.equal(envNameOf("stripe-pitchbox-test"), "STRIPE_PITCHBOX_TEST");
});

// ---- leases ------------------------------------------------------------------------------------------------------

test("every key a command takes is leased for it and given back when the command ends, whatever its exit code", async () => {
  await withKeys(async ({ ctx, relay, home }) => {
    const code = await secretCommand(ctx, ["run", "linear-vortex", "no-path-env"], {}, reporter(home, { code: 3 }));
    assert.equal(code, 3);
    assert.deepEqual(relay.state.leases.map((l) => [l.name, l.state]), [["linear-vortex", "released"], ["no-path-env", "released"]]);
    // The leases were given back after the command ended, not before: the DELETEs come after the child wrote its probe.
    assert.ok(existsSync(probeOf(home)));
  });
});

test("a command that cannot start, and a second key the head refuses, still give back the lease already taken", async () => {
  await withKeys(async ({ ctx, relay }) => {
    assert.equal(await secretCommand(ctx, ["run", "linear-vortex"], {}, ["/nonexistent/vera-test-command"]), 127);
    assert.deepEqual(relay.state.leases.map((l) => l.state), ["released"]);
  });
  await withKeys(async ({ ctx, relay, home }) => {
    await assert.rejects(secretCommand(ctx, ["run", "linear-vortex", "not-granted"], {}, reporter(home)), /No key named "not-granted" is granted to this machine/);
    assert.deepEqual(relay.state.leases.map((l) => [l.name, l.state]), [["linear-vortex", "released"]]);
    assert.ok(!existsSync(probeOf(home)), "nothing ran");
  });
});

test("secret file and env with give their lease back, also when they refuse", async () => {
  await withKeys(async ({ ctx, relay, home }) => {
    assert.equal(await secretCommand(ctx, ["file", "linear-vortex", join(home, "k.txt")]), 0);
    await assert.rejects(secretCommand(ctx, ["file", "linear-vortex", join(home, "no-folder/k.txt")]), /does not exist/);
    assert.deepEqual(relay.state.leases.map((l) => l.state), ["released", "released"]);
    await assert.rejects(envCommand(ctx, ["with", "linear-vortex"], {}, ["true"]), /is not an env key/);
    await assert.rejects(envCommand(ctx, ["with", "no-path-env"], {}, ["true"]), /has no path set/);
    assert.equal(await envCommand(ctx, ["with", "pitchbox-env"], {}, [NODE, "-e", "0"]), 0);
    assert.deepEqual(relay.state.leases.map((l) => l.state), Array(5).fill("released"));
  });
});

test("a head that does not answer the give-back does not fail a command that already ran", async () => {
  await withKeys(async ({ ctx, relay, home }) => {
    const original = relay.state.leases;
    // Answer the give-back with a failure: the lease ends by itself.
    relay.state.releaseRefusal = true;
    assert.equal(await secretCommand(ctx, ["run", "linear-vortex"], {}, reporter(home)), 0);
    assert.deepEqual(original.map((l) => l.state), ["active"]);
  });
});

test("a key that asks first is waited for and read once the owner said yes", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const out = [];
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    relay.state.secrets = { "deploy-key": { type: "token", value: "s3cret" } };
    relay.state.secretAsks = ["deploy-key"];
    ctx.stdout = (text) => out.push(text);
    assert.equal(await main(["secret", "get", "deploy-key", "--show"], ctx), 0);
    assert.match(out.join(""), /s3cret/);
    assert.deepEqual(relay.state.secretAsks, []);
  } finally {
    await relay.close();
    t.cleanup();
  }
});
