#!/usr/bin/env node
// The memory gate as a service (`memory-gate` service): loopback, port 8333 (`--port` or MEMORY_GATE_PORT), and on the compose install Hindsight's model relay on a socket in the memory directory (`VERA_MEMORY_SOCKETS`).
// Reads, per start and never from argv: the real Hindsight key (the tenant's `HINDSIGHT_API_KEY` credential, through the vault
// reader) and the head's key (`memory-gate.key` under the tenant's credential root). Hindsight's address is MEMORY_GATE_HINDSIGHT_URL, else
// the install's own Hindsight service on the compose profile, else http://127.0.0.1:8888 (`hindsight-compose.mjs`).
// The model work on a person's archive is theirs to pay (`payer.mjs`): Hindsight's calls reach the relay naming the bank, and the cleanup asks for the person's model
// and account as the person jobs do (`person-jobs.mjs`, the `memory` audience). Everything else (the group's archive) is the installation's.
// The same process runs the memory cleanup (`cleanup-runner.mjs`): on the schedule of the tenant's `memory.cleanup`, and by hand through the gate's `/cleanup/<bank>`.
// Its state lives in MEMORY_CLEANUP_DIR (default `~/.local/state/vera/<tenant id>/memory-cleanup`). Its merge step calls the memory model (`memory-model.mjs`): the provider's
// key through the vault reader, or, on a plan, the same accounts of the memory role the relay spends.
// Its themes step (`themes.mjs`) keeps each archive's catalogue of themes under `themes/` of that directory, which the gate serves read-only to the head at `/themes/<bank>`.
// The questions the cleanup keeps about memories that contradict each other are served at `/conflicts/<bank>` (`conflicts.mjs`), and a person's own memory switch at `/pause/<bank>` (`pause.mjs`, its files in
// MEMORY_PAUSE_DIR, default `~/.local/state/vera/<tenant id>/memory-pause`): both to the head's key only.
// The weekly memory digest (`digest.mjs`) pushes each person their open questions and the week's automatic changes; its state is `digest.json` beside the cleanup's.
// Its conflicts step (`conflicts.mjs`) keeps each archive's conflict records under `conflicts/` of that directory; the gate reads them to mark a recall result that is in an open
// conflict and answers `answer_memory_conflict` and `correct_memory` from them (`gate-tools.mjs`).
// The voice a tool call of the head is made for (`voice-tags.mjs`) is the one `agents.json` records for the agent the head names, and the tags it adds are the tenant file's (`voices[].client`):
// `agents.json` is VERA_AGENTS_FILE (the compose install mounts the sync's file there), else `~/.local/state/vera/<tenant id>/agents.json`.
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { startGate } from "./gate.mjs";
import { createVoiceTags } from "./voice-tags.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HINDSIGHT_RELAY, MEMORY_SOCKETS_ENV } from "../../shared/sockets.mjs";
import { MEMORY_GATE_PORT, readMemoryGateKey } from "./gate-key.mjs";
import { hindsightUrlFor, memoryBedrock, memoryPlan, runsHindsight } from "./hindsight-compose.mjs";
import { startModelRelay } from "./model-relay.mjs";
import { createServiceSubscription } from "../../providers/service-subscription.mjs";
import { createJobLedger } from "../../providers/job-ledger.mjs";
import { createPersonJobs, JobWaitingError } from "../../providers/person-jobs.mjs";
import { createHeadPeople, createMemoryPayer } from "./payer.mjs";
import { createKeyNotice, toldFile } from "./key-notice.mjs";
import { createKeyTry } from "../settings/own-keys.mjs";
import { providerOfRef } from "../../providers/model-providers.mjs";
import { createBedrockMessages } from "../../providers/bedrock-invoke.mjs";
import { credentialOf } from "../../providers/model-providers.mjs";
import { bedrockCredentialsDir } from "../../secrets/bedrock-credentials.mjs";
import { createCleanupRunner, TICK_MS } from "./cleanup-runner.mjs";
import { createDigest } from "./digest.mjs";
import { createMarks } from "../memory-map/marks.mjs";
import { createMapStore } from "../memory-map/map.mjs";
import { memoryModel } from "./memory-model.mjs";
import { createPauseStore, defaultPauseDir } from "./pause.mjs";
import { createLibraryClient } from "./library-client.mjs";
import { personKeyOfBank } from "../../tenant/memory-bank.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { erasedSet } from "../../erasure/erased.mjs";
import { readDerivationKey } from "../../secrets/identity-service.mjs";
import { createMemoryEraser, memoryRemaining } from "./erase.mjs";
import { memoryExporters, teamMemoryExporters } from "./export.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? process.env.MEMORY_GATE_PORT ?? MEMORY_GATE_PORT : argv[portArg + 1]);

const tenant = loadTenant(tenantDir());
const headKey = readMemoryGateKey(credentialRootFor(tenant, clientsDir()));
if (!headKey) throw new Error("memory gate: no memory-gate.key under the tenant's credential root; run `veractl render` first");
const hindsightKey = credentialReader(tenant)("HINDSIGHT_API_KEY");

const hindsightUrl = hindsightUrlFor();
const log = (entry) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
// The install's Hindsight extracts with a plan: the relay on a socket of the memory directory spends the accounts given to the memory role (`model-relay.mjs`); the
// `hindsight-relay` service puts it on a port of Hindsight's bridge. The cleanup's merge step spends the same accounts.
const plan = memoryPlan(tenant);
const subscription = plan ? createServiceSubscription({ tenant, serviceId: "memory" }) : null;
// With the memory model on Bedrock the same relay signs each call of Hindsight for Bedrock with the short-lived credentials the secrets broker keeps for the provider (or the host's instance role):
// Hindsight's container holds no AWS variable (`bedrock-invoke.mjs`).
const onBedrock = memoryBedrock(tenant);
const bedrock = onBedrock
  ? createBedrockMessages({ provider: { ...onBedrock.provider, credential: credentialOf(onBedrock.provider) }, modelId: onBedrock.modelId, aws: { dir: bedrockCredentialsDir(process.env.HOME ?? homedir(), tenant.id) } })
  : null;
// With the skills feature on, the cleanup also compares memories with the person's rules and skills (`library-conflicts.mjs`) and a person's answer edits a skill or decides a rule's proposal through the skills
// service (`library-client.mjs`): its bearer is the tenant's `SKILLS_API_KEY`, read at each call. The person of a bank is read from the tenant file as it is now.
const library = tenant.features.skills && tenant.skills && tenant.credentials.SKILLS_API_KEY
  ? createLibraryClient({ url: `http://127.0.0.1:${tenant.skills.port}`, token: () => credentialReader(loadTenant(tenantDir()))("SKILLS_API_KEY"), personKeyOf: (bank) => personKeyOfBank(loadTenant(tenantDir()), bank) })
  : null;
const cleanupDir = process.env.MEMORY_CLEANUP_DIR ?? join(homedir(), ".local", "state", "vera", tenant.id, "memory-cleanup");
// The memory model's calls are counted in the head's ledger: a person's under them and the account of theirs that paid, the installation's (the group's archive) under
// nobody, on the accounts given to the memory role.
const ledger = createJobLedger({ token: () => headKey, log });
const tenantNow = () => loadTenant(tenantDir());
const payer = createMemoryPayer({
  tenant: tenantNow,
  jobs: createPersonJobs({ tenant: tenantNow, aud: "memory", bearer: () => headKey, ledger }),
  people: createHeadPeople({ token: () => headKey }),
  tryKey: createKeyTry(),
  notice: createKeyNotice({ file: toldFile(cleanupDir), tenant: tenantNow, log }),
});
const recordRelayed = ({ model, usage, accountId, userId, ownKey, provider = providerOfRef(tenant, tenant.models.routing.memoryAgent) }) =>
  ledger.record({ job: "memory", userId, providerId: provider.id, providerKind: provider.kind, model, accountId, ownKey, usage });
// What the map service looks at: the banks written to or cleaned.
const marks = createMarks(join(cleanupDir, "marks"));
// The archives of erased people, which nothing opens, cleans or writes about again (`../../erasure/erased.mjs`).
const erased = erasedSet({ file: join(cleanupDir, "erased-accounts.json"), key: () => readDerivationKey(tenant.id) });
const gone = (bank) => {
  const person = personKeyOfBank(tenantNow(), bank);
  return person !== null && erased.has(person);
};
const cleanup = createCleanupRunner({
  gone,
  marks,
  hindsightUrl,
  hindsightKey,
  dir: cleanupDir,
  loadTenant: () => loadTenant(tenantDir()),
  modelFor: async (current, bank) => {
    try {
      const session = await payer.session(bank);
      if (session) return { call: session.call };
    } catch (err) {
      if (!(err instanceof JobWaitingError)) throw err;
      return { reason: err.message, resetsAt: err.reason === "window" ? err.resetsAt : null };
    }
    return memoryModel(current, { readCredential: credentialReader(current), subscription, record: (row) => ledger.record({ ...row, job: "memory" }) });
  },
  library,
  log,
});

const pauses = createPauseStore(process.env.MEMORY_PAUSE_DIR ?? defaultPauseDir(tenant.id));
const digest = createDigest({ dir: cleanupDir, conflicts: cleanup.conflicts, pauses, loadTenant: () => loadTenant(tenantDir()), log, gone: (userId) => erased.has(userId) });

const erase = createErasureRoute({
  tenant: () => {
    try {
      return tenantNow();
    } catch {
      return null;
    }
  },
  log,
  erased,
  erase: createMemoryEraser({ tenant: tenantNow, hindsightUrl, hindsightKey, cleanupDir, pauses, cleanup }),
  remaining: (person) => memoryRemaining({ tenant: tenantNow, hindsightUrl, hindsightKey, cleanupDir, pauses }, person),
  exporters: memoryExporters({ tenant: tenantNow, hindsightUrl, hindsightKey }),
  teamExporters: teamMemoryExporters({ tenant: tenantNow, hindsightUrl, hindsightKey }),
});

const gate = await startGate({
  erase,
  gone,
  port,
  hindsightUrl,
  hindsightKey,
  headKey,
  voices: createVoiceTags({
    tenantFile: join(tenantDir(), "tenant.yaml"),
    agentsFile: process.env.VERA_AGENTS_FILE ?? join(homedir(), ".local", "state", "vera", tenant.id, "agents.json"),
    load: () => loadTenant(tenantDir()),
  }),
  themes: cleanup.themes,
  marks,
  maps: createMapStore(join(cleanupDir, "map")),
  conflicts: cleanup.conflicts,
  pauses,
  cleanup,
  library,
  log,
});
cleanup.startTimer();
digest.startTimer(TICK_MS);
if ((subscription || bedrock) && !process.env[MEMORY_SOCKETS_ENV]) throw new Error(`memory gate: the memory model is on a plan or on Bedrock and ${MEMORY_SOCKETS_ENV} names no directory for its relay's socket`);
// The relay serves every Hindsight of the install's own: a person's archive is sent through it whatever the installation's memory model is paid with.
const bedrockModels = new Map();
const bedrockFor = (provider, modelId) => {
  const id = `${provider.id}/${modelId}`;
  if (!bedrockModels.has(id)) bedrockModels.set(id, createBedrockMessages({ provider: { ...provider, credential: credentialOf(provider) }, modelId, aws: { dir: bedrockCredentialsDir(process.env.HOME ?? homedir(), tenant.id) } }));
  return bedrockModels.get(id);
};
const relay = runsHindsight(tenant) && process.env[MEMORY_SOCKETS_ENV]
  ? await startModelRelay({
      path: join(process.env[MEMORY_SOCKETS_ENV], HINDSIGHT_RELAY.socket),
      plan: plan ?? (bedrock ? "bedrock" : null),
      key: hindsightKey,
      proxyUrl: subscription?.url,
      apiKey: () => subscription.apiKey(),
      accounts: () => subscription.accounts(plan),
      bedrock,
      payer,
      readKey: (provider) => credentialReader(tenantNow())(credentialOf(provider)),
      bedrockFor,
      record: recordRelayed,
    })
  : null;
process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level: "info", msg: "memory gate listening", host: "127.0.0.1", port: gate.port })}\n`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    Promise.all([gate.close(), relay?.close(), cleanup.close(), digest.close()]).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
