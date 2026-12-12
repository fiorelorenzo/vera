#!/usr/bin/env node
// The memory gate as a service (`memory-gate` service): loopback, port 8333 (`--port` or MEMORY_GATE_PORT), and on the compose install also a Unix socket in the agents' socket directory (`ASSISTANT_AGENT_SOCKETS`) for run tokens, and Hindsight's model relay on a socket in the memory directory (`ASSISTANT_MEMORY_SOCKETS`), LOR-816.
// Reads, per start and never from argv: the real Hindsight key (the tenant's `HINDSIGHT_API_KEY` credential, through the vault
// reader) and the head's key (`memory-gate.key` under the tenant's credential root). Hindsight's address is MEMORY_GATE_HINDSIGHT_URL, else
// the install's own Hindsight service on the compose profile, else http://127.0.0.1:8888 (`hindsight-compose.mjs`); run tokens live in MEMORY_RUNS_DIR (default `defaultRunsDir(<tenant id>)`), shared with the dispatch service.
// The people's memory keys (LOR-900, `memory-keys.mjs`) live in MEMORY_KEYS_DIR (default `~/.local/state/assistant/<tenant id>/memory-keys`, beside the cleanup's state).
// The same process runs the memory cleanup (LOR-873, `cleanup-runner.mjs`): on the schedule of the tenant's `memory.cleanup`, and by hand through the gate's `/cleanup/<bank>`.
// Its state lives in MEMORY_CLEANUP_DIR (default `~/.local/state/assistant/<tenant id>/memory-cleanup`). Its merge step calls the memory model (LOR-889, `memory-model.mjs`): the provider's
// key through the vault reader, or, on a plan, the same accounts of the memory role the relay spends.
// Its themes step (LOR-1075, `themes.mjs`) keeps each archive's catalogue of themes under `themes/` of that directory, which the gate serves read-only to the head at `/themes/<bank>`.
// The voice a tool call of the head is made for (LOR-934, `voice-tags.mjs`) is the one `agents.json` records for the agent the head names, and the tags it adds are the tenant file's (`voices[].client`):
// `agents.json` is ASSISTANT_AGENTS_FILE (the compose install mounts the sync's file there), else `~/.local/state/assistant/<tenant id>/agents.json`.
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { startGate } from "./gate.mjs";
import { createVoiceTags } from "./voice-tags.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_CHANNELS, AGENT_SOCKETS_ENV, HINDSIGHT_RELAY, MEMORY_SOCKETS_ENV } from "../../shared/agent-sockets.mjs";
import { MEMORY_GATE_PORT, readMemoryGateKey } from "./gate-key.mjs";
import { defaultKeysDir } from "./memory-keys.mjs";
import { hindsightUrlFor, memoryPlan } from "./hindsight-compose.mjs";
import { startModelRelay } from "./model-relay.mjs";
import { createServiceSubscription } from "../../providers/service-subscription.mjs";
import { defaultRunsDir } from "./run-tokens.mjs";
import { createCleanupRunner } from "./cleanup-runner.mjs";
import { memoryModel } from "./memory-model.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? process.env.MEMORY_GATE_PORT ?? MEMORY_GATE_PORT : argv[portArg + 1]);

const tenant = loadTenant(tenantDir());
const headKey = readMemoryGateKey(credentialRootFor(tenant, clientsDir()));
if (!headKey) throw new Error("memory gate: no memory-gate.key under the tenant's credential root; run `assistant render` first");
const hindsightKey = credentialReader(tenant)("HINDSIGHT_API_KEY");

const hindsightUrl = hindsightUrlFor();
const log = (entry) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
// The install's Hindsight extracts with a plan (LOR-792): the relay on a socket of the memory directory spends the accounts given to the memory role (`model-relay.mjs`); the
// `hindsight-relay` service puts it on a port of Hindsight's bridge. The cleanup's merge step spends the same accounts.
const plan = memoryPlan(tenant);
const subscription = plan ? createServiceSubscription({ tenant, serviceId: "memory" }) : null;
const cleanup = createCleanupRunner({
  hindsightUrl,
  hindsightKey,
  dir: process.env.MEMORY_CLEANUP_DIR ?? join(homedir(), ".local", "state", "assistant", tenant.id, "memory-cleanup"),
  loadTenant: () => loadTenant(tenantDir()),
  modelFor: (current) => memoryModel(current, { readCredential: credentialReader(current), subscription }),
  log,
});

const gate = await startGate({
  port,
  workerSocket: process.env[AGENT_SOCKETS_ENV] ? join(process.env[AGENT_SOCKETS_ENV], AGENT_CHANNELS.memory.socket) : undefined,
  hindsightUrl,
  hindsightKey,
  headKey,
  keysDir: process.env.MEMORY_KEYS_DIR ?? defaultKeysDir(tenant.id),
  runsDir: process.env.MEMORY_RUNS_DIR ?? defaultRunsDir(tenant.id),
  voices: createVoiceTags({
    tenantFile: join(tenantDir(), "tenant.yaml"),
    agentsFile: process.env.ASSISTANT_AGENTS_FILE ?? join(homedir(), ".local", "state", "assistant", tenant.id, "agents.json"),
    load: () => loadTenant(tenantDir()),
  }),
  themes: cleanup.themes,
  cleanup,
});
cleanup.startTimer();
if (subscription && !process.env[MEMORY_SOCKETS_ENV]) throw new Error(`memory gate: the memory model is on a plan and ${MEMORY_SOCKETS_ENV} names no directory for its relay's socket`);
const relay = subscription
  ? await startModelRelay({ path: join(process.env[MEMORY_SOCKETS_ENV], HINDSIGHT_RELAY.socket), plan, key: hindsightKey, proxyUrl: subscription.url, apiKey: () => subscription.apiKey(), prefixes: () => subscription.prefixes(plan) })
  : null;
process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level: "info", msg: "memory gate listening", host: "127.0.0.1", port: gate.port })}\n`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    Promise.all([gate.close(), relay?.close(), cleanup.close()]).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
