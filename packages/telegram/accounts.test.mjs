// LOR-937: the supervisor that runs each person's own telegram-mcp inside the telegram-mcp image. It is Python and runs in that image, so this runs it with the box's own python3 and a stand-in for
// upstream's `main.py` that records what it was started with: the plan, then the supervisor itself (a process is started only for an account that is signed in, again when it is signed in again,
// stopped when its account leaves the file, and never given a bearer of the gate).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const skip = python.status === 0 ? false : "python3 is not installed";

function fixture(t, accounts) {
  const root = mkdtempSync(join(tmpdir(), "telegram-accounts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const app = join(root, "app");
  mkdirSync(data, { recursive: true });
  mkdirSync(app, { recursive: true });
  // The stand-in for `main.py`: it writes what it was given to `<MCP_PORT>.started` and stays up until its supervisor is gone.
  writeFileSync(join(app, "main.py"), [
    "import json, os, time",
    "keep = {k: v for k, v in os.environ.items() if k.startswith(('MCP_', 'TELEGRAM_'))}",
    "with open(os.path.join(os.environ['TELEGRAM_SESSION_NAME'] + '.started.' + str(time.time_ns())), 'w') as f: json.dump(keep, f)",
    "parent = os.getppid()",
    "while os.getppid() == parent: time.sleep(0.2)",
  ].join("\n"));
  const config = join(root, "accounts.json");
  const write = (list) => writeFileSync(config, JSON.stringify({ dataDir: data, accounts: list }));
  write(accounts);
  return { root, data, app, config, write };
}

const run = (config, args = []) => spawnSync("python3", [join(HERE, "accounts.py"), "--config", config, ...args], { encoding: "utf8" });
const started = (data, account) => (existsSync(join(data, account)) ? readdirSync(join(data, account)).filter((f) => f.includes(".started.")) : []);
const until = async (ok, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`gave up: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

test("each account is its own process on its own port and its own directory of the volume, and no key of the gate is in what is printed", { skip }, (t) => {
  const { config, data } = fixture(t, [
    { account: "sam", port: 8801, expectedUsername: "sam_tg" },
    { account: "ann", port: 8802, expectedUsername: null },
  ]);
  const r = run(config, ["--plan"]);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.map((p) => [p.account, p.port]), [["sam", 8801], ["ann", 8802]]);
  assert.equal(plan[0].env.MCP_PORT, "8801");
  assert.equal(plan[0].env.TELEGRAM_SESSION_NAME, join(data, "sam", "telegram"));
  assert.equal(plan[1].env.TELEGRAM_SESSION_NAME, join(data, "ann", "telegram"), "a login each: one person's process can never answer with another's");
  assert.equal(plan[0].env.TELEGRAM_ALIASES_FILE, join(data, "sam", "aliases.json"));
  assert.equal(plan[0].env.TELEGRAM_TRANSCRIPT_CACHE_DIR, join(data, "sam", "transcripts"));
  assert.equal(plan[0].env.TELEGRAM_EXPECTED_USERNAME, "sam_tg");
  assert.equal(plan[1].env.TELEGRAM_EXPECTED_USERNAME, undefined);
  assert.ok(!/TOKEN/.test(r.stdout));
});

test("two accounts on one port, or one account twice, are refused before anything starts", { skip }, (t) => {
  assert.match(run(fixture(t, [{ account: "a", port: 8801 }, { account: "b", port: 8801 }]).config, ["--plan"]).stderr, /port 8801 is used by two accounts/);
  assert.match(run(fixture(t, [{ account: "a", port: 8801 }, { account: "a", port: 8802 }]).config, ["--plan"]).stderr, /account a is listed twice/);
});

test("a process is started for an account that is signed in, started again when it is signed in again, and stopped when its account leaves the file; the gate's bearers never reach it", { skip }, async (t) => {
  const { root, data, app, config, write } = fixture(t, [{ account: "sam", port: 8801 }, { account: "ann", port: 8802 }]);
  mkdirSync(join(data, "sam"), { recursive: true });
  writeFileSync(join(data, "sam", "telegram.session"), "");
  const child = spawn("python3", [join(HERE, "accounts.py"), "--config", config], {
    env: { ...process.env, TELEGRAM_MCP_APP_DIR: app, TELEGRAM_API_ID: "12345", TELEGRAM_MCP_TOKEN_SAM: "gate-bearer-of-sam", TELEGRAM_MCP_USER_TOKEN_SAM: "second-bearer-of-sam" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  t.after(() => child.kill("SIGTERM"));

  await until(() => started(data, "sam").length === 1, "sam's process is started");
  const given = JSON.parse(readFileSync(join(data, "sam", started(data, "sam")[0]), "utf8"));
  assert.equal(given.MCP_PORT, "8801");
  assert.equal(given.TELEGRAM_API_ID, "12345", "the installation's application is shared");
  assert.ok(!Object.keys(given).some((k) => /TOKEN/.test(k)), "no bearer of the gate in the process of an account");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual(started(data, "ann"), [], "an account that is not signed in has no process: upstream would only refuse to start");

  // Signed in again: `linked.json` moves, and that account's process is started on the new session.
  writeFileSync(join(data, "sam", "linked.json"), "{}");
  utimesSync(join(data, "sam", "linked.json"), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  await until(() => started(data, "sam").length === 2, "sam's process is restarted on the new session");

  // An account that is signed in later is started without touching sam's.
  mkdirSync(join(data, "ann"), { recursive: true });
  writeFileSync(join(data, "ann", "telegram.session"), "");
  await until(() => started(data, "ann").length === 1, "ann's process is started once she is signed in");
  assert.equal(started(data, "sam").length, 2);

  // An account that leaves the file is stopped: its process is not started again after it is rewritten away.
  write([{ account: "ann", port: 8802 }]);
  utimesSync(config, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  await new Promise((resolve) => setTimeout(resolve, 2500));
  writeFileSync(join(data, "sam", "linked.json"), "{ }");
  utimesSync(join(data, "sam", "linked.json"), new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(started(data, "sam").length, 2, "sam is gone from the file: nothing starts it again");
  assert.match(errors, /sam: stopping, its entry changed/);
  assert.ok(root);
});

test("the container's healthcheck passes with nobody signed in and fails for a signed-in account whose process does not answer", { skip }, (t) => {
  const { data, config } = fixture(t, [{ account: "sam", port: 8801 }]);
  const check = () => spawnSync("python3", [join(HERE, "healthcheck.py"), config], { encoding: "utf8" });
  assert.equal(check().status, 0, "a fresh install is healthy");
  mkdirSync(join(data, "sam"), { recursive: true });
  writeFileSync(join(data, "sam", "telegram.session"), "");
  const r = check();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sam does not answer on port 8801/);
});
