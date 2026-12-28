// A run's keys against a real container engine, the real sandbox guard, the real image's entry and `vera-lease`, the real egress service's lease socket and the real broker behind its door: a run that
// names a key uses it with `vera-lease` (as a value and as a file that is gone afterwards), loses the token and the lease when it ends or is killed, is refused a key its person was not granted, one the
// proxy adds to requests or another person's, and the run's code never sees the broker's service key. Needs the daemon's socket and a sandbox image built from this tree
// (`VERA_TEST_SANDBOX_IMAGE`, else a local `vera-sandbox`: CI builds `deploy/sandbox/Dockerfile`).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needs, needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { DEPLOY, MEMBER, OWNER, VALUE, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";
import { createSandboxEgress } from "../sandbox-egress/egress.mjs";
import { dockerClient, sandboxRuntime } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";

const DAEMON = "/var/run/docker.sock";
function localSandboxImage() {
  if (process.env.VERA_TEST_SANDBOX_IMAGE) return process.env.VERA_TEST_SANDBOX_IMAGE;
  for (const reference of ["*/*/vera-sandbox", "*/vera-sandbox", "vera-sandbox"]) {
    const r = spawnSync("docker", ["image", "ls", "--filter", `reference=${reference}`, "--format", "{{.ID}}"], { encoding: "utf8" });
    const id = r.status === 0 ? r.stdout.split("\n").find(Boolean) : null;
    if (id) return id;
  }
  return null;
}
const IMAGE = existsSync(DAEMON) ? localSandboxImage() : null;
/** An image from before the lease socket has no `vera-lease` and an entry that does not pipe it: that is the build to make, not a failure of the code. */
const hasLease = () => IMAGE !== null && spawnSync("docker", ["run", "--rm", "--entrypoint", "sh", IMAGE, "-c", "test -x /usr/local/bin/vera-lease && grep -q lease.sock /usr/local/bin/sandbox-entry"]).status === 0;
const SKIP = needsProc() || needs("the container engine's socket and a sandbox image built from this tree, with vera-lease in it (VERA_TEST_SANDBOX_IMAGE, or a vera-sandbox image of deploy/sandbox/Dockerfile in the local Docker)", hasLease);

const JOBS = { cpus: 1, memoryMb: 1024, timeoutSeconds: 120, outputMb: 50, homeMb: 5120, concurrentPerPerson: 4, totalMemoryMb: 8192 };
const SERVICE_KEY = `broker-key-${"k".repeat(40)}`;
const EGRESS_KEY = `egress-key-${"e".repeat(40)}`;
const JOBS_KEY = `jobs-key-${"j".repeat(40)}`;
const A = { userId: "uA", voice: "chat", email: OWNER };
const B = { userId: "uB", voice: "chat", email: MEMBER };
const INJECTED = `${VALUE}-injected`;

// By this file's own tenant name (`ls`): the files of a suite run side by side, and another file's run is not a leftover of this one's.
const leftovers = () => spawnSync("docker", ["ps", "-aq", "--filter", "label=com.vera.sandbox=true", "--filter", "name=vera-sandbox-ls--"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

describe("a run's keys, in a real container", { skip: SKIP }, () => {
  let dir;
  let umask;
  let guard;
  let sandbox;
  let egress;
  let server;
  let broker;
  let service;
  let workspace;
  const refusals = [];

  before(async () => {
    // The container's user is uid 1000; a test run as another uid lets it into what the test makes.
    umask = process.umask(0);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-lease-docker-")));
    const data = join(dir, "data");
    const sockets = join(dir, "sockets");
    mkdirSync(sockets, { mode: 0o777 });
    broker = makeBroker();
    broker.seal("sandbox-api", INJECTED);
    broker.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
    server = createBrokerServer({ broker: broker.broker, key: () => SERVICE_KEY, egressKey: () => EGRESS_KEY, jobsKey: () => JOBS_KEY });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    service = createBrokerClient({ url, key: () => SERVICE_KEY });
    egress = createSandboxEgress({
      dir: sockets,
      logDir: join(dir, "egress-logs"),
      broker: createBrokerClient({ url, key: () => EGRESS_KEY }),
      ownNames: ["vera.example.test"],
      modes: { dir: 0o755, socket: 0o666 },
      now: broker.now,
    });
    workspace = createWorkspace({ dir: data });
    const policy = sandboxPolicyFromTenant({ id: "ls", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: realpathSync(data), egressRoot: sockets });
    const socket = join(dir, "guard.sock");
    guard = serve({ policy, socket, upstream: DAEMON, log: (line) => (String(line).includes("refused") ? refusals.push(line) : undefined) });
    await new Promise((resolve) => (guard.listening ? resolve() : guard.once("listening", resolve)));
    sandbox = createSandbox({
      workspace,
      runs: sandboxRuntime(dockerClient({ socketPath: socket })),
      tenantId: "ls",
      image: IMAGE,
      hostRoot: realpathSync(data),
      egress: { root: sockets, control: egress },
      leases: createBrokerClient({ url, key: () => JOBS_KEY }),
      jobs: JOBS,
    });
  });

  after(async () => {
    guard?.close();
    await egress?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    broker?.cleanup();
    rmSync(dir, { recursive: true, force: true });
    process.umask(umask);
  });

  const run = async (caller, code, extra = {}) => {
    const out = await sandbox.run(caller, { runtime: "shell", code, ...extra });
    assert.deepEqual(leftovers(), [], "no container is left after a call");
    assert.deepEqual(refusals, [], "the guard refused nothing the service asked");
    return out;
  };
  const lines = (out) => out.stdout.trim().split("\n");
  const field = (out, name) => lines(out).find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
  const brokerUrl = () => `http://127.0.0.1:${server.address().port}`;
  // As the egress service's relay presents a token it was handed on the owner's socket (the one way the broker honours it).
  const tokenIsOver = (token) => createBrokerClient({ url: brokerUrl(), key: () => EGRESS_KEY }).asRelayedJob(token, OWNER).grants().then(() => false, (err) => err.status === 401);

  test("a run that names a key leases it through vera-lease as a value and as a file, holds no other key, and loses the token and the lease when the call ends", async () => {
    const out = await run(
      A,
      [
        'echo "token=$VERA_RUN_KEY"',
        'echo "env-token=$(env | grep -c VERA_LEASE_TOKEN || true)"',
        'echo "broker-key=$(env | grep -c -F broker-key || true)"',
        'echo "listed=$(vera-lease list | cut -d" " -f1 | tr "\\n" ",")"',
        'echo "value=$(vera-lease get deploy-token)"',
        "vera-lease file deploy-token /tmp/sdk/key.json -- sh -c 'echo \"file=$(cat /tmp/sdk/key.json)\"; echo \"mode=$(stat -c %a /tmp/sdk/key.json)\"'",
        'echo "left=$(ls /tmp/sdk | wc -l)"',
        `echo "on-disk=$(grep -rl -F ${JSON.stringify(DEPLOY)} /work /home/sandbox /tmp 2>/dev/null | wc -l)"`,
      ].join("\n"),
      { secrets: ["deploy-token"] },
    );
    assert.equal(out.ok, true, out.error);
    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.keysWarning, undefined);
    assert.match(field(out, "token"), /^jt_[0-9a-f]{64}$/);
    assert.equal(field(out, "env-token"), "0", "the variable the service passes is not left in the code's environment");
    assert.equal(field(out, "broker-key"), "0", "nor any key of the installation's");
    assert.equal(field(out, "listed"), "deploy-token,", "the token names the keys of the call");
    assert.equal(field(out, "value"), DEPLOY);
    assert.equal(field(out, "file"), DEPLOY);
    assert.equal(field(out, "mode"), "600");
    assert.equal(field(out, "left"), "0", "the file is gone when its command ends");
    assert.equal(field(out, "on-disk"), "0", "and the value is in no file of the run");
    assert.equal(await tokenIsOver(field(out, "token")), true, "the call is over, and so is its token");
    // The token is no credential on its own: not as the broker's bearer, not for the service that minted it.
    const alone = await fetch(`${brokerUrl()}/v1/grants`, { method: "POST", headers: { authorization: `Bearer ${field(out, "token")}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(alone.status, 401);
    const leases = (await service.list({ secret: "deploy-token" })).leases;
    assert.equal(leases.length, 2, "one lease for the value and one for the file");
    assert.ok(leases.every((lease) => lease.state === "released" || lease.state === "revoked"), "no lease is alive");
    assert.ok(leases.every((lease) => lease.holder.person === OWNER && lease.holder.kind === "job"));
    assert.equal(broker.auditText().includes(DEPLOY), false, "the broker's record holds no value");
  });

  test("a run killed for its time loses its keys with it: the token is refused and no container is left", async () => {
    const out = await run(A, ['echo "token=$VERA_RUN_KEY"', "vera-lease get deploy-token >/dev/null", "sleep 120"].join("\n"), { secrets: ["deploy-token"], timeoutSeconds: 3 });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.timedOut, true);
    assert.equal(await tokenIsOver(field(out, "token")), true);
    assert.ok((await service.list({ secret: "deploy-token" })).leases.every((lease) => lease.state !== "active"));
  });

  test("a key the person was not granted, another person's key, a key the proxy adds to requests and a name that is not one are refused before a container starts", async () => {
    for (const [caller, secrets, reason] of [
      [A, ["keeper-own"], /no key named "keeper-own" is granted to your sandbox/],
      [A, ["sandbox-api"], /"sandbox-api" is added by the egress proxy to your requests to api\.sandbox\.test/],
      [B, ["deploy-token"], /no key named "deploy-token" is granted to your sandbox/],
      [A, ["Not A Name"], /secrets is a list of at most 16 key names/],
    ]) {
      const out = await sandbox.run(caller, { runtime: "shell", code: "true", secrets });
      assert.equal(out.ok, false, secrets.join());
      assert.match(out.error, reason);
      assert.deepEqual(leftovers(), []);
    }
  });

  test("another person's run leases that person's keys through the same socket directory layout and cannot lease the first person's", async () => {
    const out = await run(
      B,
      ['echo "listed=$(vera-lease list | cut -d" " -f1 | tr "\\n" ",")"', 'echo "team=$(vera-lease get team-ssh | head -c 22)"', 'vera-lease get deploy-token --show 2>&1 | sed "s/^/deploy: /"; echo "deploy-exit=${PIPESTATUS[0]}"'].join("\n"),
      { secrets: ["team-ssh"] },
    );
    assert.equal(out.ok, true, out.error);
    assert.equal(field(out, "listed"), "team-ssh,");
    assert.equal(field(out, "team"), "-----BEGIN FIXTURE KEY");
    assert.match(out.stdout, /deploy: vera-lease: no key named "deploy-token" is granted to this run/);
    assert.equal(field(out, "deploy-exit"), "1");
    assert.ok(!out.stdout.includes(DEPLOY));
  });

  test("a run that names no key has no token, no channel and nothing to lease", async () => {
    const out = await run(A, ['echo "token=${VERA_RUN_KEY:-none}"', 'echo "channel=${VERA_RUN_CHANNEL:-none}"', "vera-lease get deploy-token --show 2>&1 | head -1"].join("\n"));
    assert.equal(out.ok, true, out.error);
    assert.equal(field(out, "token"), "none");
    assert.equal(field(out, "channel"), "none");
    assert.match(out.stdout, /this run has no channel to lease keys through/);
  });
});
