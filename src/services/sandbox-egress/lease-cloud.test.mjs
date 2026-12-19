// A run's cloud and database keys, with the real broker behind its real door and the real `vera-lease` of the image in front of it (the lease socket is `lease-relay.test.mjs`'s): the run reads AWS
// credentials made from a key it never holds, through the `credential_process` of a profile whose file names the key and nothing else, and a connection string only in the command that needs it. When the run
// ends nothing more is minted, and neither the long key nor a DSN is in anything the run was given besides the command's own environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { DSN_READ_ONLY, DSN_WRITABLE, LONG_KEY, OWNER, addCloudSecrets, fakeSts, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";
import { serveLeaseRelay } from "./lease-relay.mjs";

const VERA_LEASE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "deploy", "lease", "vera-lease");
const SERVICE_KEY = `broker-key-${"k".repeat(40)}`;
const JOBS_KEY = `jobs-key-${"j".repeat(40)}`;
const EGRESS_KEY = `egress-key-${"e".repeat(40)}`;
const JOB = (n) => `ws-${String(n).padStart(12, "0")}`;
const NAMES = ["aws-role", "aws-user", "db-readonly", "db-writable"];

/** The broker over HTTP with STS faked, the relay on a socket and a loopback port piped to it, as the container's entry makes it. */
async function stack(t, answer) {
  const sts = fakeSts(answer);
  const f = makeBroker({ fetch: sts.fetch });
  addCloudSecrets(f);
  const server = createBrokerServer({ broker: f.broker, key: () => SERVICE_KEY, egressKey: () => EGRESS_KEY, jobsKey: () => JOBS_KEY });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "lc-"));
  const socket = join(dir, "lease.sock");
  const relay = await serveLeaseRelay({ socket, broker: createBrokerClient({ url, key: () => EGRESS_KEY }), person: () => OWNER, mode: 0o600 });
  const pipe = createNetServer((client) => {
    const upstream = connect({ path: socket });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolve) => pipe.listen(0, "127.0.0.1", resolve));
  const channel = `http://127.0.0.1:${pipe.address().port}`;
  t.after(async () => {
    pipe.close();
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = createBrokerClient({ url, key: () => SERVICE_KEY });
  const jobs = createBrokerClient({ url, key: () => JOBS_KEY });
  /** `vera-lease` as a run's code runs it: a home of its own, the channel and the token, and nothing else of the installation. `{ child, done, printed }`: the process, what it ended with, and a wait for some output. */
  const start = (token, args) => {
    const child = spawn(process.execPath, [VERA_LEASE, ...args], { env: { PATH: process.env.PATH, HOME: dir, VERA_RUN_KEY: token, VERA_RUN_CHANNEL: channel, VERA_LEASE_ASK_POLL_MS: "50" } });
    let stdout = "";
    let stderr = "";
    const waiting = [];
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (const check of waiting.splice(0)) check();
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
    const printed = (text) =>
      new Promise((resolve) => {
        const check = () => (stdout.includes(text) ? resolve() : waiting.push(check));
        check();
      });
    return { child, done, printed };
  };
  return {
    f,
    sts,
    dir,
    service,
    jobs,
    mint: async (job) => (await jobs.mintJob({ person: OWNER, job, secrets: NAMES }, { label: "workspace run" })).token,
    start,
    run: (token, args) => start(token, args).done,
  };
}

const isTreeFree = (dir, text) => {
  const found = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(at, entry.name));
      else if (entry.isFile() && readFileSync(join(at, entry.name), "utf8").includes(text)) found.push(join(at, entry.name));
    }
  };
  walk(dir);
  return found.length === 0;
};

test("vera-lease aws prints the credential_process document of STS credentials made from the key, and the key itself is nowhere in the run, the answer or the record", async (t) => {
  const s = await stack(t);
  const token = await s.mint(JOB(1));
  const out = await s.run(token, ["aws", "aws-role"]);
  assert.equal(out.code, 0, out.stderr);
  const session = JSON.parse(out.stdout);
  assert.deepEqual(Object.keys(session).sort(), ["AccessKeyId", "Expiration", "SecretAccessKey", "SessionToken", "Version"]);
  assert.deepEqual([session.Version, session.AccessKeyId, session.Expiration], [1, "ASIAFIXTURE1", "2026-12-04T10:15:00Z"]);
  assert.deepEqual([s.sts.calls.length, s.sts.calls[0].params.get("Action"), s.sts.calls[0].params.get("DurationSeconds")], [1, "AssumeRole", "1800"]);
  for (const text of [out.stdout, out.stderr, s.f.auditText()]) assert.equal(text.includes(LONG_KEY.secretAccessKey) || text.includes(LONG_KEY.accessKeyId), false);
  assert.equal(isTreeFree(s.dir, LONG_KEY.secretAccessKey), true, "no file of the run's home holds the key");
  // `--ttl` is the length of the credentials, bounded by what STS can make and the key allows.
  assert.equal((await s.run(token, ["aws", "aws-role", "--ttl", "1000"])).code, 0);
  assert.equal(s.sts.calls[1].params.get("DurationSeconds"), "1000");
  // The lease was given back as soon as the credentials were handed on.
  assert.deepEqual((await s.service.list({ secret: "aws-role" })).leases.map((lease) => lease.state), ["released", "released"]);
});

test("an AWS client run through aws-config reads the credentials from a private profile that holds the key's name only, and the file is gone with the command", async (t) => {
  const s = await stack(t);
  const token = await s.mint(JOB(2));
  // The command does what the AWS CLI does with the profile: it reads `credential_process` from AWS_CONFIG_FILE and runs it; it also prints its own environment and the file.
  const script = 'cat "$AWS_CONFIG_FILE"; echo "=== env"; env; echo "=== credentials"; $(sed -n "s/^credential_process = //p" "$AWS_CONFIG_FILE"); echo "=== file"; echo "$AWS_CONFIG_FILE"';
  const out = await s.run(token, ["aws-config", "aws-role", "--region", "eu-west-1", "--", "sh", "-c", script]);
  assert.equal(out.code, 0, out.stderr);
  const [config, rest] = out.stdout.split("=== env\n");
  assert.match(config, /^\[profile vera\]\ncredential_process = \S+vera-lease aws aws-role\nregion = eu-west-1\n$/);
  const [environment, tail] = rest.split("=== credentials\n");
  const [credentials, file] = tail.split("=== file\n");
  assert.equal(JSON.parse(credentials).AccessKeyId, "ASIAFIXTURE1");
  assert.match(environment, /^AWS_PROFILE=vera$/m);
  assert.doesNotMatch(environment, /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)=/m, "the credentials go to the client through the profile, not through the environment");
  for (const text of [config, environment, out.stderr]) assert.equal(text.includes(LONG_KEY.secretAccessKey) || text.includes(LONG_KEY.accessKeyId), false);
  assert.equal(config.includes("ASIAFIXTURE"), false, "the profile file holds no credential at all");
  assert.equal(existsSync(file.trim()), false, "the profile is removed when the command ends");
});

test("when AWS refuses to make the credentials the run is told AWS's own code and nothing of the key, and no lease is left alive", async (t) => {
  const s = await stack(t, () => ({ status: 403, text: "<ErrorResponse><Error><Code>AccessDenied</Code><Message>no</Message></Error></ErrorResponse>" }));
  const token = await s.mint(JOB(6));
  const out = await s.run(token, ["aws", "aws-role"]);
  assert.equal(out.code, 1);
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /AWS refused to make credentials \(AccessDenied\).*\(key "aws-role"\)/);
  assert.doesNotMatch(out.stderr, /does not answer/);
  assert.equal(out.stderr.includes(LONG_KEY.secretAccessKey), false);
  assert.deepEqual((await s.service.list({ state: "active" })).leases, []);
});

test("when the run ends vera-lease aws gets nothing and AWS is not asked again", async (t) => {
  const s = await stack(t);
  const token = await s.mint(JOB(3));
  assert.equal((await s.run(token, ["aws", "aws-user"])).code, 0);
  assert.equal(s.sts.calls.length, 1);
  await s.jobs.revokeJob(JOB(3), { label: "workspace run" });
  const after = await s.run(token, ["aws", "aws-user"]);
  assert.equal(after.code, 1);
  assert.equal(after.stdout, "");
  assert.match(after.stderr, /the run's key was refused/);
  assert.equal(s.sts.calls.length, 1, "the end of the run is the end of the minting");
});

test("vera-lease dsn runs one command with the connection string in a variable, DATABASE_URL or the one named, and holds the lease for that command alone", async (t) => {
  const s = await stack(t);
  const token = await s.mint(JOB(4));
  const plain = await s.run(token, ["dsn", "db-readonly", "--", "sh", "-c", 'printf %s "$DATABASE_URL"']);
  assert.deepEqual([plain.code, plain.stdout], [0, DSN_READ_ONLY]);
  const named = await s.run(token, ["dsn", "--as", "PGURL", "db-readonly", "--", "sh", "-c", 'printf %s "$PGURL|${DATABASE_URL-none}"']);
  assert.deepEqual([named.code, named.stdout], [0, `${DSN_READ_ONLY}|none`]);
  // The lease is alive while the command runs and is given back when it ends; the run keeps nothing.
  const running = s.start(token, ["dsn", "db-readonly", "--", "sh", "-c", "echo ready; read held; true"]);
  await running.printed("ready");
  assert.equal((await s.service.list({ secret: "db-readonly", state: "active" })).leases.length, 1);
  running.child.stdin.end();
  assert.equal((await running.done).code, 0);
  assert.deepEqual((await s.service.list({ secret: "db-readonly" })).leases.map((lease) => lease.state), ["released", "released", "released"]);
  // The lease is asked for the longest a run may hold, so an ordinary command does not outlive it.
  const [longest] = (await s.service.list({ secret: "db-readonly" })).leases.sort((a, b) => Date.parse(a.issuedAt) - Date.parse(b.issuedAt));
  assert.equal(Date.parse(longest.expiresAt) - Date.parse(longest.issuedAt), 900_000);
  for (const [args, why] of [[["dsn", "--as", "PATH", "db-readonly", "--", "true"], /not one/], [["dsn", "aws-user", "--", "true"], /type aws, not dsn/], [["aws", "db-readonly"], /type dsn, not aws/]]) {
    const out = await s.run(token, args);
    assert.notEqual(out.code, 0);
    assert.match(out.stderr, why);
    assert.equal(out.stdout.includes(DSN_READ_ONLY), false);
  }
  assert.equal(isTreeFree(s.dir, "db.example.test"), true, "no file of the run's home holds a connection string");
});

test("a connection string that can write waits for the person's yes, and with a standing one for its host the run gets it", async (t) => {
  const s = await stack(t);
  const token = await s.mint(JOB(5));
  const asked = await s.run(token, ["dsn", "db-writable", "--host", "db.example.test", "--", "sh", "-c", 'printf %s "$DATABASE_URL"']);
  assert.equal(asked.code, 1);
  assert.equal(asked.stdout, "");
  assert.match(asked.stderr, /"db-writable" asks the person first, and this run has no way to ask/);
  assert.equal(asked.stderr.includes(DSN_WRITABLE), false);
  await s.service.approve({ person: OWNER, secret: "db-writable", kind: "standing", scope: "host:db.example.test" }, { label: "task panel", email: OWNER });
  const lent = await s.run(token, ["dsn", "db-writable", "--host", "db.example.test", "--", "sh", "-c", 'printf %s "$DATABASE_URL"']);
  assert.deepEqual([lent.code, lent.stdout], [0, DSN_WRITABLE]);
  // The run ends and the lease with it: the string is not lent again.
  await s.jobs.revokeJob(JOB(5), { label: "workspace run" });
  assert.equal((await s.run(token, ["dsn", "db-writable", "--host", "db.example.test", "--", "true"])).code, 1);
});
