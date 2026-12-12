// LOR-1149: the broker as a real process, the way the compose service runs it: it refuses to start without its key, serves on loopback with it, keeps its ledger in its state directory, and a
// restart of the process keeps a lease alive and a revocation revoked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { DEPLOY, MACHINE, RUN, makeBroker } from "./broker.fixture.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "service.mjs");
const KEY = `broker-key-${"s".repeat(40)}`;

function envOf(f, keyFile) {
  const home = join(f.scratch, "home");
  mkdirSync(home, { recursive: true });
  return { HOME: home, ASSISTANT_TENANT_DIR: f.dir, ASSISTANT_CLIENTS_DIR: f.clients, ASSISTANT_VAULT_KEY_FILE: f.env.ASSISTANT_VAULT_KEY_FILE, ASSISTANT_STATE_DIR: join(f.scratch, "state"), BROKER_KEY_FILE: keyFile, BROKER_HOST: "127.0.0.1" };
}

test("it does not start without its key, and starts with it", async (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  const keyFile = join(f.scratch, "broker.key");
  const env = envOf(f, keyFile);
  assert.throws(() => execFileSync(process.execPath, [SCRIPT], { env: { ...process.env, ...env, BROKER_PORT: "0" }, stdio: "pipe" }), (err) => err.status === 1 && /the broker's key is missing/.test(String(err.stdout)));
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const { child } = await startListeningServer({ script: SCRIPT, portEnv: "BROKER_PORT", env });
  child.kill("SIGTERM");
});

test("a lease survives a restart of the process and so does a revocation; the state is the broker's own and private", async (t) => {
  const f = makeBroker();
  const children = [];
  t.after(() => {
    for (const child of children) child.kill("SIGTERM");
    f.cleanup();
  });
  const keyFile = join(f.scratch, "broker.key");
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const env = envOf(f, keyFile);
  const first = await startListeningServer({ script: SCRIPT, portEnv: "BROKER_PORT", env });
  children.push(first.child);
  let client = createBrokerClient({ url: first.base, key: () => KEY });
  const live = (await client.issue(RUN(), { secret: "deploy-token" })).lease;
  const gone = (await client.issue(MACHINE(), { secret: "deploy-token" })).lease;
  await client.revoke({ id: gone.id }, { label: "test" });
  assert.equal((await client.use(RUN(), live.id)).value, DEPLOY);
  // A caller that names itself something else, over the real socket, is another caller.
  await assert.rejects(client.use(RUN({ runId: "run_2" }), live.id), (err) => err.status === 404);
  first.child.kill("SIGTERM");
  await new Promise((resolve) => first.child.on("exit", resolve));
  const second = await startListeningServer({ script: SCRIPT, portEnv: "BROKER_PORT", env });
  children.push(second.child);
  client = createBrokerClient({ url: second.base, key: () => KEY });
  assert.equal((await client.use(RUN(), live.id)).value, DEPLOY, "the lease lives through the restart");
  await assert.rejects(client.use(MACHINE(), gone.id), (err) => err.code === "lease_ended");
  const ledger = join(env.ASSISTANT_STATE_DIR, "broker", "leases.json");
  assert.equal(statSync(ledger).mode & 0o777, 0o600);
  assert.ok(!readFileSync(ledger, "utf8").includes(DEPLOY), "the ledger holds no value");
  assert.equal(statSync(join(env.ASSISTANT_STATE_DIR, "broker", "audit.jsonl")).mode & 0o777, 0o600);
});
