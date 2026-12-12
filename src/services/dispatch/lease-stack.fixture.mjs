// What the tests of a run's leases (`run-lease.server.test.mjs`, `vera-lease.test.mjs`) stand on: the real dispatch service on a port of its own with its run channel's socket, the real secrets
// broker behind it (the engine and its HTTP surface, in this process, on a tenant with keys of every shape), and the run records the service reads. Not a test file itself.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant } from "./multi-user.fixture.mjs";
import { egressKeyFor, runKeyFor } from "./run-key.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { createBrokerServer } from "../secrets-broker/http.mjs";
import { makeBroker } from "../secrets-broker/broker.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const BROKER_KEY = `broker-key-${"b".repeat(40)}`;
export const OWNER = USERS.owner;

/** Starts the stack. `env` is set on this process too (a test that imports `dispatch.mjs` reads the same broker). Resolves an object whose `stop()` ends everything and removes what it made. */
export async function startLeaseStack() {
  const home = mkdtempSync(join(tmpdir(), "dispatch-lease-"));
  const RUNS = join(home, ".local/state/agent-pickup/runs");
  const clients = join(home, "clients");
  mkdirSync(RUNS, { recursive: true });
  mkdirSync(join(home, ".cache/tmp"), { recursive: true });
  mkdirSync(join(clients, "homebase"), { recursive: true });
  writeFileSync(join(clients, "homebase", "settings.token"), "settings-key\n");
  const identityKeyFile = join(home, "identity.key");
  writeFileSync(identityKeyFile, `${KEY}\n`);
  const brokerKeyFile = join(home, "broker.key");
  writeFileSync(brokerKeyFile, `${BROKER_KEY}\n`, { mode: 0o600 });
  const tenantDir = join(home, "tenant");

  const broker = makeBroker({ owner: OWNER.email });
  const brokerServer = createBrokerServer({ broker: broker.broker, key: () => BROKER_KEY });
  await new Promise((resolve) => brokerServer.listen(0, "127.0.0.1", resolve));
  const brokerUrl = `http://127.0.0.1:${brokerServer.address().port}`;
  const client = createBrokerClient({ url: brokerUrl, key: () => BROKER_KEY });
  writeTenant(tenantDir, {});
  const file = join(tenantDir, "tenant.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^credentials:\n/m, "credentials:\n  SETTINGS_API_KEY: settings.token\n"));
  const env = { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: clients, ASSISTANT_IDENTITY_KEY_FILE: identityKeyFile, ANTHROPIC_API_KEY: "test", ASSISTANT_AGENT_IMAGE: "assistant-worker:test", ASSISTANT_AGENT_NETWORK: "assistant-agents", BROKER_URL: brokerUrl, BROKER_KEY_FILE: brokerKeyFile };
  Object.assign(process.env, env);
  delete process.env.NODE_TEST_CONTEXT;
  const sockets = join(home, "run-sockets");
  mkdirSync(sockets, { recursive: true });
  const { child, port } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { ...process.env, ASSISTANT_AGENT_SOCKETS: sockets } });
  const bearer = readFileSync(join(clients, "homebase", "dispatch.token"), "utf8").trim();
  const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));
  return {
    home,
    broker,
    brokerServer,
    client,
    server: { base: `http://127.0.0.1:${port}`, port, socket: join(sockets, "run.sock"), bearer },
    readRun,
    /** A live run of the owner (or of `extra`'s person), as dispatch records it. */
    writeRun: (identifier, extra = {}) => writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, runId: `run_${identifier}`, kind: "task", state: "running", startedAt: "2026-12-04T10:00:00.000Z", userId: OWNER.uid, userEmail: OWNER.email, ...extra })),
    /** The key the run is given: the same HMAC the service checks. */
    keyOf: (identifier) => runKeyFor(bearer, readRun(identifier)),
    /** The key the run's egress proxy asks with (LOR-1170): never the run's own. */
    egressKeyOf: (identifier) => egressKeyFor(bearer, readRun(identifier)),
    async stop() {
      child.kill("SIGTERM");
      await new Promise((resolve) => brokerServer.close(resolve));
      broker.cleanup();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
