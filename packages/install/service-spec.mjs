// LOR-641, LOR-1126: what each service of the installation is, as a container runs it: a compose service whose command is `run-service.mjs <name>`, and
// THIS table is the one place that says what that command and its environment are, computed from the tenant with `mergeValues`
// (`packages/core/service-values.mjs`), so a port, a token file or a retention changed in the tenant file reaches a container.
import { posix } from "node:path";
import { SETTINGS_CREDENTIAL } from "@assistant/core/tenant.mjs";
import { UNITS, mergeValues } from "@assistant/core/service-values.mjs";
import { API_KEY_FILE, MANAGEMENT_KEY_FILE } from "@assistant/core/subscription-proxy.mjs";
import { credentialOf, providerOfRef, serviceModelRef, webSearchToolOffered } from "@assistant/core/model-providers.mjs";
import { servesAgentsFromPool } from "@assistant/core/agent-pool.mjs";
import { MEMORY_GATE_KEY_FILE } from "../memory/gate-key.mjs";
import { GWS_IMAGE, HOSTED_PROFILES, OPENWA_IMAGE, OPENWA_PORT, TELEGRAM_IMAGE, TELEGRAM_PORT, hostedOf } from "@assistant/core/hosted-servers.mjs";
import { TIMER_SCHEDULES } from "./schedule.mjs";
import { HINDSIGHT_LOOPBACK } from "../memory/hindsight-compose.mjs";

/**
 * @typedef {Object} ServiceDef
 * @property {string} unit - the unit file it replaces (`UNITS[].output`).
 * @property {"services"|"worker"} image - which image runs it: `worker` ships omp and the coding agents.
 * @property {string} script - the entry, relative to the repository root.
 * @property {string} [interpreter] - what runs `script` when it is not a node script (`bash` for a shell one); `node` by default.
 * @property {(v: ReturnType<typeof mergeValues>) => string[]} [args]
 * @property {(v: ReturnType<typeof mergeValues>, home: string) => Record<string, string>} [env] - the unit's own `Environment=` lines beyond the ones every unit has.
 * @property {boolean} [agentEnv] - also gets the container harness's agent environment (`containerHarness.workerEnv`): it runs omp itself.
 * @property {boolean} [docker] - needs the Docker API (through the guard socket, never the daemon's own).
 * @property {boolean} [push] - sends Web Push to the owner's devices (`pushToEveryDevice`, `pushToSubscribers`): compose.yml gives it the push directory and the VAPID key, and no other service has them.
 */

/** The head's Mongo, published on loopback by compose.yml; every service shares the host's network namespace. */
export const MONGO_URI = "mongodb://127.0.0.1:27018/LibreChat";

/** The environment of a service that reads the database: where its password file is (the copy it was given); nothing when the tenant has no database password (a devbox). */
const mongoEnv = (v) => (v.mongoPasswordFile ? { MONGO_PASSWORD_FILE: v.mongoPasswordFile } : {});

const TMP = (v, home) => ({ TMPDIR: `${home}/.cache/tmp` });

/** @type {Record<string, ServiceDef>} */
export const SERVICES = {
  dispatch: { unit: "assistant-dispatch.service", image: "worker", script: "packages/dispatch-mcp/server.mjs", push: true },
  escalation: { unit: "assistant-escalation.service", image: "services", script: "packages/escalation/server.mjs", push: true },
  "browser-broker": { unit: "assistant-browser-broker.service", image: "services", script: "packages/browser-guard/profile-broker.mjs", env: (v) => ({ ASSISTANT_TENANT: v.tenant }), docker: true },
  "browser-live": { unit: "assistant-browser-live.service", image: "services", script: "packages/browser-guard/live-server.mjs", env: (v) => ({ ASSISTANT_TENANT: v.tenant, BROWSER_LIVE_PORT: String(v.ports.live) }) },
  // Runs no omp since LOR-721: a page reader and a call to the research model's provider, so it needs no coding agent and no agent environment.
  websearch: { unit: "assistant-websearch.service", image: "services", script: "packages/websearch-mcp/server.mjs" },
  skills: { unit: "assistant-skills.service", image: "services", script: "packages/skills/server.mjs", args: (v) => ["--tenant", v.tenant], env: (v, home) => ({ ...mongoEnv(v), ...TMP(v, home) }) },
  "routine-notify": { unit: "assistant-routine-notify.service", image: "services", script: "packages/routine-notify/server.mjs", args: (v) => ["--tenant", v.tenant], env: (v, home) => ({ ROUTINE_NOTIFY_USER_ID: v.ownerUserId, ...mongoEnv(v), ...TMP(v, home) }), push: true },
  watch: {
    unit: "assistant-watch.service",
    image: "services",
    script: "packages/watch-mcp/server.mjs",
    args: (v) => ["--port", String(v.ports.watch), "--tenant", v.tenant],
    env: (v, home) => ({ WATCH_TOKEN_FILE: v.watchTokenFile, LIBRECHAT_INBOX_TOKEN_FILE: v.inboxTokenFile, ASSISTANT_STATE_DIR: `${home}/.local/state/assistant/${v.tenant}/watch`, ...TMP(v, home) }),
    push: true,
  },
  pages: {
    unit: "assistant-pages.service",
    image: "services",
    script: "packages/pages-mcp/server.mjs",
    args: (v) => ["--port", String(v.ports.pages)],
    env: (v, home) => ({ PAGES_TOKEN_FILE: v.pagesTokenFile, ASSISTANT_STATE_DIR: `${home}/.local/state/assistant/${v.tenant}/pages`, ...TMP(v, home) }),
  },
  artifacts: {
    unit: "assistant-artifacts.service",
    image: "services",
    script: "packages/artifacts/server.mjs",
    args: (v) => ["--port", String(v.ports.artifacts)],
    env: (v, home) => ({
      ARTIFACTS_DIR: v.artifactsDir,
      ARTIFACTS_TOKEN_FILE: v.artifactsTokenFile,
      ARTIFACTS_BASE_URL: v.artifactsBaseUrl,
      ARTIFACTS_RETENTION_DAYS: String(v.artifactsRetentionDays),
      ARTIFACTS_MAX_BYTES: String(v.artifactsMaxBytes),
      ...TMP(v, home),
    }),
  },
  // The Settings area's apply path (LOR-634). It listens on loopback like every service; the compose service block gives it the daemon's
  // socket and the product's host copy (docs/install.md, "What holds the Docker socket").
  settings: {
    unit: "assistant-settings.service",
    image: "services",
    script: "packages/settings/service.mjs",
    args: (v) => ["--port", String(v.ports.settings)],
    env: (v, home) => ({ ASSISTANT_STATE_DIR: `${home}/.local/state/assistant/${v.tenant}`, ...TMP(v, home) }),
  },
  // LOR-1149: the secrets broker: the one process that opens the value of a machine key and hands it out as a short-lived lease. Its own state (the ledger of leases, its audit chain) is under the services' home;
  // the vault key, the credentials and the tenant are mounted read-only (compose.yml). It listens on the host's loopback for the Settings service and dispatch, which hold its key.
  "secrets-broker": { unit: "assistant-secrets-broker.service", image: "services", script: "packages/broker/service.mjs", env: (v, home) => ({ ASSISTANT_STATE_DIR: `${home}/.local/state/assistant/${v.tenant}`, BROKER_PORT: String(v.ports.secretsBroker), ...TMP(v, home) }) },
  // LOR-638: the gate between every agent and Hindsight. It reads the real key and the head's key from the credentials it is given, never from its command line.
  "memory-gate": { unit: "assistant-memory-gate.service", image: "services", script: "packages/memory/server.mjs", args: (v) => ["--port", String(v.ports.memoryGate)] },
  "budget-guard": { unit: "assistant-budget-guard.service", image: "worker", script: "packages/harness-local/budget-guard.mjs", agentEnv: true, push: true },
  // LOR-784: the hourly pass of the worktree reaper. The worker image has git, `gh` and the product's tree; `reap.sh` is its entry, which holds the lock and the
  // time limit. It shares dispatch's process namespace (compose.yml): a run's supervisor is a process of the dispatch container, and the reaper
  // keeps a worktree whose supervisor is still alive.
  reap: { unit: "assistant-reap.service", image: "worker", script: "packages/dispatch-mcp/reap.sh", interpreter: "bash" },
  // LOR-783: the installation's own check, once a minute. It asks the daemon for the project's containers through a read-only guard of its own (compose.yml), judges them with `doctor`'s
  // rules, probes the connectors that declare a healthcheck, and pushes the owner through the push directory and key the other pushers hold. It runs no coding agent.
  "self-monitor": { unit: "assistant-self-monitor.service", image: "services", script: "packages/cli/bin/assistant.mjs", args: (v) => ["self-monitor", "--tenant", v.tenant], push: true },
};

/**
 * LOR-766: the containers of the servers an install hosts (`hosted` on a server of the tenant file, `packages/core/hosted-servers.mjs`). Third parties' images, so no
 * `run-service.mjs` entry and no unit, like the subscription proxy: this table is what `deploy/compose/compose.yml` must say about each one (profile, image, what it
 * publishes, where its state is), and `service-spec.test.mjs` fails when the file and the table disagree, the same way it does for a unit.
 *
 * `publishes` is the loopback address a container with its own network publishes (`ports:`); `network: "host"` is one that binds a loopback port itself. `imageVar` is the
 * install setting that may name another image (compose.yml writes `${VAR:-image}`). `state` is the container path of the mount that holds what the person would lose with
 * it: a named volume or a directory of the install's data, never a path of the box.
 */
export const HOSTED_CONTAINERS = {
  "gws-accounts": { kind: "google-workspace", profile: HOSTED_PROFILES["google-workspace"], image: GWS_IMAGE, network: "host", publishes: [], state: "/app/store_creds" },
  openwa: { kind: "openwa", profile: HOSTED_PROFILES.openwa, image: OPENWA_IMAGE, publishes: [`127.0.0.1:${OPENWA_PORT}:${OPENWA_PORT}`], state: "/app/data" },
  // telegram-mcp is on a network of its own with the gate and publishes nothing: upstream's HTTP transport has no authentication, so the gate is the one door.
  "telegram-mcp": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: TELEGRAM_IMAGE, imageVar: "ASSISTANT_TELEGRAM_IMAGE", publishes: [], state: "/app/data" },
  // The gate is the same Caddy image the install's proxy runs.
  "telegram-gate": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: "caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d", imageVar: "ASSISTANT_PROXY_IMAGE", publishes: [`127.0.0.1:${TELEGRAM_PORT}:${TELEGRAM_PORT}`], state: null },
  // LOR-782: the idle container the Settings area runs the Telegram sign-in in (`packages/telegram/pair.py`): the server's own image and volume, nothing published.
  "telegram-login": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: TELEGRAM_IMAGE, imageVar: "ASSISTANT_TELEGRAM_IMAGE", publishes: [], state: "/app/data" },
};

/**
 * LOR-768: the one container of the install that is neither a unit's nor a third party's: the forwarder that publishes Hindsight on the host's loopback when the tenant asks
 * (`memory.loopbackPorts`). It runs the services image (`packages/install/tcp-forward.mjs`), sits on the memory bridge at a fixed address, and publishes only `127.0.0.1` ports; like
 * the hosted containers it is a row here that `deploy/compose/compose.yml` must agree with (`loopback.test.mjs`).
 */
export const LOOPBACK_CONTAINERS = {
  [HINDSIGHT_LOOPBACK.service]: { profile: HINDSIGHT_LOOPBACK.profile, imageVar: "ASSISTANT_SERVICES_IMAGE", image: "assistant-services:latest", address: HINDSIGHT_LOOPBACK.address, publishes: [`127.0.0.1:\${ASSISTANT_HINDSIGHT_LOOPBACK_API:-8888}:${HINDSIGHT_LOOPBACK.forwards.api}`, `127.0.0.1:\${ASSISTANT_HINDSIGHT_LOOPBACK_UI:-9999}:${HINDSIGHT_LOOPBACK.forwards.ui}`] },
};

/** The Google OAuth client files of the tenant's hosted accounts: the one credential `gws-accounts` is given (each its own file, never a `credentials:` entry, so the head's `secrets.env` never holds them). */
const googleClientFiles = (t) => hostedOf(t, "google-workspace").map((server) => ({ file: server.hosted.clientFile }));

// What a service is given of the credentials directory: its own copy of exactly these files, never the directory (`render-compose.mjs` writes
// `<state>/svc/<service>/credentials/<tenant>/<file>`, compose mounts it read-only where the service looks for them). A credential is named by ref
// (the file it resolves to is the tenant's), or by file name for the two that are not `credentials:` entries.
const MODEL_REFS = ["ANTHROPIC_API_KEY", "ANTHROPIC_ENDPOINT_URL"];
const inboxRefs = (t) => (t.inbox?.senders ?? []).map((s) => s.tokenRef);
const agentRefs = (t) => Object.values(t.containerHarness?.workerEnv ?? {});
/**
 * The Linear key dispatch reads (`dispatch.linearTokenFile`), when the tenant names it as a file of the credentials the service is given
 * (`/run/assistant/credentials/<tenant>/<file>`): the one place a path of the tenant file is a path of the container, so the file is handed over by name.
 */
const linearFiles = (t) => {
  const prefix = `/run/assistant/credentials/${t.id}/`;
  const file = t.dispatch?.linearTokenFile;
  const name = typeof file === "string" && file.startsWith(prefix) ? file.slice(prefix.length) : "";
  return name && !name.includes("/") && name !== "." && name !== ".." ? [{ file: name }] : [];
};
const modelRefs = (t) => MODEL_REFS.filter((ref) => ref in t.credentials);
/** The credential of the model provider service `id` calls with a key (an API-key provider; a plan has none, `planFiles`). */
const providerRefs = (t, id) => {
  const provider = providerOfRef(t, serviceModelRef(t, id));
  return provider && credentialOf(provider) ? [credentialOf(provider)] : [];
};
/** The credential of the research model's provider, only where some voice is offered `web_search` (a voice whose own model cannot search): the one case the service calls a provider. */
const researchRefs = (t) => (t.voices.some((voice) => webSearchToolOffered(t, voice)) ? providerRefs(t, "research") : []);
/**
 * What the dispatch service holds to serve the agents' model relay (LOR-811, `packages/dispatch-mcp/agent-relay.mjs`), where the agents spend the person's accounts of the pool: the proxy's
 * client key (it puts the account's prefix on the model and calls the proxy with it). The Settings service's key it also uses (to ask which accounts a person may spend, signed as that
 * person) is given to dispatch on every install (`SETTINGS_CREDENTIAL`, which LOR-813's GitHub calls need too). Nothing of the management key: the relay reads no account list of its own.
 * Only on an install that serves its agents from the pool (`servesAgentsFromPool`).
 */
const relayRefs = (t) => (servesAgentsFromPool(t) ? [{ file: API_KEY_FILE }] : []);
/** The proxy's client and management keys, for a service whose model is on a plan: it reads which accounts are given to it and calls the proxy with the client key (`core/service-subscription.mjs`). */
const planFiles = (t, id) => (providerOfRef(t, serviceModelRef(t, id))?.kind === "subscription" ? [{ file: API_KEY_FILE }, { file: MANAGEMENT_KEY_FILE }] : []);
/** True for a server on the install's own loopback: one of its containers, which the check already watches (and which may need the head's identity key to be called). */
const onLoopback = (server) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(server.transport.url).hostname);
  } catch {
    return false;
  }
};

/** The tenant's servers the installation's own check calls: a header key, a healthcheck and an address that is not the install's own. A connector whose key expired is what this sees; a container that stopped is seen through its container. */
export const probedServers = (t) => t.servers.filter((server) => server.auth?.kind === "header" && server.healthcheck && server.transport?.kind === "streamable-http" && !onLoopback(server));
const masterFile = (t) => (t.containerBrowser?.secretFile ? { file: t.containerBrowser.secretFile } : null);

/** @type {Record<string, (tenant: import("@assistant/core/tenant.mjs").Tenant) => (string | { file: string })[]>} */
export const SERVICE_CREDENTIALS = {
  // The master secret too, for a tenant on the container browser: the panel's take-control and a worker's handoff open a profile's screen from here (LOR-764).
  // The skills service's key too, when the tenant has one (LOR-925): a run is given its person's library and writes back to it through this process, which signs the person's identity.
  dispatch: (t) => ["DISPATCH_API_KEY", SETTINGS_CREDENTIAL, ...(t.features.skills ? ["SKILLS_API_KEY"] : []), ...inboxRefs(t), ...modelRefs(t), ...agentRefs(t), ...linearFiles(t), ...providerRefs(t, "translation"), ...planFiles(t, "translation"), ...relayRefs(t), ...[masterFile(t)].filter(Boolean)],
  // The master secret too, for a tenant on the container browser: the handoff opens a profile's screen with that profile's own derived key (LOR-764).
  escalation: (t) => ["DISPATCH_API_KEY", ...inboxRefs(t), ...modelRefs(t), ...[masterFile(t)].filter(Boolean)],
  "browser-broker": (t) => [masterFile(t)].filter(Boolean),
  "browser-live": (t) => [masterFile(t)].filter(Boolean),
  websearch: (t) => ["WEBSEARCH_API_KEY", ...researchRefs(t), ...planFiles(t, "research")],
  // Not the Settings key, which would let it sign the owner's identity: the push to the skills repository asks Settings for the GitHub App's token with its own `SKILLS_API_KEY`, the one route
  // that bearer opens (LOR-915). Same host network as dispatch, so `settingsUrlFor` is as reachable.
  skills: (t) => ["SKILLS_API_KEY", "MONGO_PASSWORD", ...modelRefs(t), ...providerRefs(t, "skills"), ...planFiles(t, "skills")],
  watch: (t) => ["WATCH_API_KEY", ...inboxRefs(t)],
  pages: () => ["PAGES_API_KEY"],
  "routine-notify": (t) => [...inboxRefs(t), "MONGO_PASSWORD"],
  // The operator key (`artifacts-operator.token`, beside the bearer key's file, docs/servers/artifacts.md) is no declared credential, so it is a file by name: the service is given its own
  // copy when the credential root has one (a devbox's, carried by a move; the owner's own tools hold the same value) and starts with the operator key off, logged, when it has none (LOR-768).
  artifacts: () => ["ARTIFACTS_API_KEY", { file: "artifacts-operator.token" }],
  // The guard reads each plan account's windows through the subscription proxy: its management key, a file the render makes under the credential root.
  "budget-guard": (t) => [...modelRefs(t), ...agentRefs(t), ...(t.features.subscriptionProxy ? [{ file: MANAGEMENT_KEY_FILE }] : [])],
  settings: () => [],
  // Not a credential of the tenant: the broker's service key is a file of the state directory (`broker.key`, made by `render`) and the keys' values are read from the whole credentials folder (compose.yml mounts it read-only).
  "secrets-broker": () => [],
  // The header keys of the servers it probes with a real call (`doctor`'s server check, `probedServers`).
  "self-monitor": (t) => probedServers(t).map((server) => server.auth.ref),
  // It removes worktrees and asks `gh` about a merged pull request only for an issue run: no credential of its own (a run that needs one is kept, never removed on a guess).
  reap: () => [],
  "gws-accounts": googleClientFiles,
  // With a memory model on a plan the gate's process also runs the relay Hindsight reaches the proxy through (`packages/memory/model-relay.mjs`): it reads which accounts are given to the memory role and calls the proxy.
  // The cleanup's merge step (LOR-889) spends the same accounts; a memory model on an API key is not given to the gate, and the step is skipped with that reason.
  "memory-gate": (t) => ["HINDSIGHT_API_KEY", { file: MEMORY_GATE_KEY_FILE }, ...(providerOfRef(t, t.models.routing.memoryAgent)?.kind === "subscription" ? [{ file: API_KEY_FILE }, { file: MANAGEMENT_KEY_FILE }] : [])],
};

/**
 * `{ file, ref?, target }` for each credential file a service is given; `ref` is the credential's name when it is a `credentials:` entry (the vault's additional data is `<tenant>/<ref>`),
 * and `target` is where the service's copy goes, relative to the directory the service resolves credentials under (`ASSISTANT_CLIENTS_DIR`): `<tenant>/<file>` for a plain name, and a
 * `{ path }` entry's own path, which `resolveCredentialPath` reads relative to that directory, not to the tenant's folder. `file` is the name a render reports: the plain name, or that path.
 */
export function credentialEntriesOf(name, tenant) {
  const wanted = SERVICE_CREDENTIALS[name]?.(tenant) ?? [];
  const entries = new Map();
  const add = (entry) => entries.set(entry.target, entry);
  for (const entry of wanted) {
    if (typeof entry === "object") { add({ file: entry.file, target: posix.join(tenant.id, entry.file) }); continue; }
    const value = tenant.credentials[entry];
    if (typeof value === "string") add({ file: value, ref: entry, target: posix.join(tenant.id, value) });
    else if (value?.path) {
      // The schema refuses a `..` in it; a leading `/` is relative to the credentials directory all the same, as `join` reads it.
      const path = posix.join(".", value.path);
      add({ file: path, ref: entry, target: path });
    }
  }
  return [...entries.values()].sort((a, b) => a.target.localeCompare(b.target));
}

/** The credential files (relative to the tenant's credential directory) a service is given: refs that resolve to a plain file name, and fixed names. */
export function credentialFilesOf(name, tenant) {
  const wanted = SERVICE_CREDENTIALS[name]?.(tenant) ?? [];
  const files = new Set();
  for (const entry of wanted) {
    if (typeof entry === "object") { files.add(entry.file); continue; }
    const ref = tenant.credentials[entry];
    if (typeof ref === "string") files.add(ref);
  }
  return [...files].sort();
}

/**
 * LOR-904, LOR-917: the blocks of the tenant file a service reads once, when it starts, beyond the credential files it is given (`SERVICE_CREDENTIALS`). `up -d` recreates a container only when its
 * compose definition changed, so `render-compose.mjs` folds each of these, with the content of the service's credential copies, into one digest the service carries as a label
 * (`com.assistant.inputs`, compose.yml): a service whose input changed is started again by the next `up`, and one whose input did not is left running. The docker guards are compose services with no
 * `SERVICES` row: the browser guard and the settings guard build their policy from `containerBrowser`, the agents guard from `dispatch`.
 */
export const TENANT_INPUTS = {
  dispatch: ["containerBrowser"],
  escalation: ["containerBrowser"],
  "browser-broker": ["containerBrowser"],
  "browser-live": ["containerBrowser"],
  settings: ["containerBrowser"],
  "docker-guard": ["containerBrowser"],
  "docker-guard-settings": ["containerBrowser"],
  "docker-guard-agents": ["dispatch"],
};

/** Every compose service that carries the inputs label: the units' services and the guards. */
export const INPUT_SERVICES = [...new Set([...Object.keys(SERVICES), ...Object.keys(TENANT_INPUTS)])];

/** The variable `compose.env` carries a service's inputs digest in, and compose.yml's label reads. */
export const inputsVarOf = (name) => `ASSISTANT_INPUTS_${name.toUpperCase().replaceAll("-", "_")}`;

/** The compose service a unit file becomes: `assistant-<name>.service|timer` is `<name>`. */
export function serviceOfUnit(output) {
  const match = output.match(/^assistant-(.+)\.(service|timer)$/);
  if (!match) throw new Error(`install: "${output}" is not an assistant unit file`);
  return match[1];
}

/** `%h` as systemd writes it, expanded to the box's home: a path a unit would carry is a plain path here. */
const expandHome = (text, home) => (typeof text === "string" ? text.replaceAll("%h", home) : text);

/**
 * The values the unit renderer would compute for this tenant, with every path a plain one.
 *
 * @param {import("@assistant/core/tenant.mjs").Tenant} tenant
 * @param {{ repo: string, home: string, tenantDir: string, clientsDir: string, installEnv: string }} where
 */
export function serviceValues(tenant, { repo, home, tenantDir, clientsDir, installEnv }) {
  const v = mergeValues({ repo, tenantDir, clientsDir, installEnv }, tenant);
  // The database password's file, as the service sees it (`<clients dir>/<tenant>/<file>`: the copy `render-compose.mjs` gives it), when the tenant has one.
  const pw = tenant.credentials?.MONGO_PASSWORD;
  if (typeof pw === "string") v.mongoPasswordFile = `${clientsDir}/${tenant.id}/${pw}`;
  for (const key of ["ownerUserId", "inboxTokenFile", "watchTokenFile", "pagesTokenFile", "artifactsTokenFile", "artifactsDir", "artifactsBaseUrl"]) v[key] = expandHome(v[key], home);
  return v;
}

/**
 * The compose services this tenant runs: one per enabled unit of `service-values.mjs`'s `UNITS`, without the ingress
 * (the `proxy`/`tunnel` services), in the table's order.
 *
 * @param {ReturnType<typeof serviceValues>} values
 * @returns {string[]}
 */
export function enabledServices(values) {
  const out = [];
  for (const unit of UNITS) {
    if (values.features[unit.feature] === false) continue;
    const name = serviceOfUnit(unit.output);
    if (!SERVICES[name]) throw new Error(`install: unit ${unit.output} has no container definition: add "${name}" to SERVICES in packages/install/service-spec.mjs`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The command and environment of one service.
 *
 * @param {string} name
 * @param {ReturnType<typeof serviceValues>} values
 * @param {{ repo: string, home: string, node?: string }} where
 * @returns {{ image: "services"|"worker", command: string[], env: Record<string, string>, agentEnv: boolean, docker: boolean, schedule?: import("./schedule.mjs").Schedule }}
 */
export function serviceSpec(name, values, { repo, home, node = "node" }) {
  const def = SERVICES[name];
  if (!def) throw new Error(`install: no service called "${name}" (have: ${Object.keys(SERVICES).join(", ")})`);
  const env = Object.fromEntries(Object.entries(def.env?.(values, home) ?? {}).filter(([, value]) => value !== undefined).map(([k, value]) => [k, String(value)]));
  return {
    image: def.image,
    command: [def.interpreter ?? node, `${repo}/${def.script}`, ...(def.args?.(values) ?? [])],
    env,
    agentEnv: def.agentEnv === true,
    docker: def.docker === true,
    push: def.push === true,
    ...(TIMER_SCHEDULES[name] ? { schedule: TIMER_SCHEDULES[name] } : {}),
  };
}
