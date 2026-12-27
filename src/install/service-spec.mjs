// What each service of the installation is, as a container runs it: a compose service whose command is `run-service.mjs <name>`, and
// THIS table is the one place that says what that command and its environment are, computed from the tenant with `mergeValues`
// (`src/tenant/service-values.mjs`), so a port, a token file or a retention changed in the tenant file reaches a container.
import { posix } from "node:path";
import { SERVICE_FEATURE, mergeValues } from "../tenant/service-values.mjs";
import { API_KEY_FILE, MANAGEMENT_KEY_FILE } from "../providers/subscription-proxy.mjs";
import { credentialOf, providerOfRef } from "../providers/model-providers.mjs";
import { bedrockCredentialRef } from "../secrets/bedrock-credentials.mjs";
import { MEMORY_GATE_KEY_FILE } from "../services/memory-gate/gate-key.mjs";
import { CODE_KEY_FILE } from "../services/code/key.mjs";
import { CHECK_KEY_FILE } from "../shared/code-check.mjs";
import { MODEL_RELAY_KEY_FILE, RELAY_SPEND_FILE } from "../services/websearch/model-relay.mjs";
import { isCodeService, appCredentials } from "../tenant/tenant.mjs";
import { GWS_IMAGE, HOSTED_PROFILES, OPENWA_IMAGE, OPENWA_PORT, TELEGRAM_IMAGE, TELEGRAM_PORT, hostedOf } from "../tenant/hosted-servers.mjs";
import { SCHEDULES } from "./schedule.mjs";
import { backendPortOf, lazyTargets } from "./lazy-services.mjs";
import { HINDSIGHT_LOOPBACK } from "../services/memory-gate/hindsight-compose.mjs";
import { isListable } from "../shared/tool-watch.mjs";

/**
 * @typedef {Object} ServiceDef
 * @property {"services"} image - which image runs it.
 * @property {string} script - the entry, relative to the repository root.
 * @property {string} [interpreter] - what runs `script` when it is not a node script (`bash` for a shell one); `node` by default.
 * @property {(v: ReturnType<typeof mergeValues>) => string[]} [args]
 * @property {(v: ReturnType<typeof mergeValues>, home: string) => Record<string, string>} [env] - the service's own environment beyond the one every service has.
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
  // BROWSER_CHALLENGE_LOG (the bot challenges escalation writes and Settings reads) is set by compose for both, under the services' home: a value here would be each
  // container's own HOME, which differs between the two, and would override compose's in the child.
  escalation: { image: "services", script: "src/services/escalation/server.mjs", push: true },
  "browser-broker": { image: "services", script: "src/services/browser-broker/profile-broker.mjs", env: (v) => ({ VERA_TENANT: v.tenant }), docker: true },
  // The request-only services listen on a backend port of their own (`lazy-services.mjs`): the address their clients use is the activator's, which starts them on the first request. The panel's service
  // checks the Host header of every request against the address its clients use (`BROWSER_LIVE_PORT`), so it is told that one and where to listen.
  "browser-live": { image: "services", script: "src/services/browser-live/live-server.mjs", env: (v) => ({ VERA_TENANT: v.tenant, BROWSER_LIVE_PORT: String(v.ports.live), BROWSER_LIVE_LISTEN_PORT: String(backendPortOf("browser-live")) }) },
  // Runs no omp: a page reader and calls to the model provider of the person who asked, so it needs no coding agent and no agent environment.
  websearch: { image: "services", script: "src/services/websearch/server.mjs", env: (v, home) => ({ WEBSEARCH_PORT: String(backendPortOf("websearch")), VERA_RELAY_SPEND_FILE: `${home}/.local/state/${RELAY_SPEND_FILE}` }) },
  skills: { image: "services", script: "src/services/skills/server.mjs", args: (v) => ["--tenant", v.tenant], env: (v, home) => ({ ...mongoEnv(v), ...TMP(v, home) }) },
  "routine-notify": { image: "services", script: "src/services/routine-notify/server.mjs", args: (v) => ["--tenant", v.tenant], env: (v, home) => ({ ROUTINE_NOTIFY_USER_ID: v.ownerUserId, VERA_NOTICE_SERVICE: "routine-notify", ...mongoEnv(v), ...TMP(v, home) }), push: true },
  watch: {
    image: "services",
    script: "src/services/watch/server.mjs",
    args: (v) => ["--port", String(v.ports.watch), "--tenant", v.tenant],
    env: (v, home) => ({ WATCH_TOKEN_FILE: v.watchTokenFile, LIBRECHAT_INBOX_TOKEN_FILE: v.inboxTokenFile, VERA_NOTICE_SERVICE: "watch", VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}/watch`, ...TMP(v, home) }),
    push: true,
  },
  pages: {
    image: "services",
    script: "src/services/pages/server.mjs",
    args: () => ["--port", String(backendPortOf("pages"))],
    env: (v, home) => ({ PAGES_TOKEN_FILE: v.pagesTokenFile, VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}/pages`, ...TMP(v, home) }),
  },
  // The pages of each project (docs/develop/servers/projects.md): the repositories live under the services' home, so the backup carries them; a project's record is read from the head's database.
  projects: {
    image: "services",
    script: "src/services/projects/server.mjs",
    args: (v) => ["--port", String(v.ports.projects)],
    env: (v, home) => ({ PROJECTS_TOKEN_FILE: v.projectsTokenFile, VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}/projects`, ...mongoEnv(v), ...TMP(v, home) }),
  },
  // Plans that last for days (docs/develop/servers/planning.md): kept in the head's database; it reads the questions from the gate store under the services'
  // home and the drawings from the artifacts directory.
  planning: {
    image: "services",
    script: "src/services/planning/server.mjs",
    args: (v) => ["--port", String(v.ports.planning)],
    env: (v, home) => ({ PLANNING_TOKEN_FILE: v.planningTokenFile, ...mongoEnv(v), ...TMP(v, home) }),
  },
  // The copies of the linked repositories (docs/develop/servers/code-reader.md): on a volume of this service's alone (compose.yml), so no other service reads them and no backup carries them.
  "code-reader": {
    image: "services",
    script: "src/services/code-reader/server.mjs",
    args: (v) => ["--port", String(v.ports.codeReader)],
    env: () => ({ VERA_CODE_COPIES_DIR: "/var/lib/vera/code-reader" }),
  },
  // A file area per person (docs/develop/servers/workspace.md). The directory is the data directory's `workspace` folder, mounted at the path `VERA_WORKSPACE_DIR` names (compose.yml); a run of its `workspace_run` tool
  // starts a container through `docker-guard-sandbox`.
  workspace: {
    image: "services",
    script: "src/services/workspace/server.mjs",
    args: () => ["--port", String(backendPortOf("workspace"))],
    env: (v, home) => ({ WORKSPACE_DIR: v.workspaceDir, WORKSPACE_TOKEN_FILE: v.workspaceTokenFile, ...TMP(v, home) }),
    docker: true,
  },
  // The way out of a workspace run (docs/develop/servers/workspace.md, "Network"): a proxy on a Unix socket for each person whose runs may reach the public internet, which listens on no port. It is on
  // wherever the workspace is, and shares the directory of its sockets (`VERA_SANDBOX_SOCKETS`, compose.yml) with the workspace service and, as one bind of one person's directory, with a run. It asks
  // the secrets broker (a key of its own) for the keys a person's sandbox holds with `inject`, to add them to the requests to their hosts, and carries a run's lease requests to the broker on a second socket of the person's directory (`lease-relay.mjs`).
  "sandbox-egress": {
    image: "services",
    script: "src/services/sandbox-egress/server.mjs",
    env: (v, home) => ({ VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}`, ...TMP(v, home) }),
  },
  artifacts: {
    image: "services",
    script: "src/services/artifacts/server.mjs",
    args: () => ["--port", String(backendPortOf("artifacts"))],
    env: (v, home) => ({
      ARTIFACTS_DIR: v.artifactsDir,
      ARTIFACTS_TOKEN_FILE: v.artifactsTokenFile,
      ARTIFACTS_BASE_URL: v.artifactsBaseUrl,
      ARTIFACTS_RETENTION_DAYS: String(v.artifactsRetentionDays),
      ARTIFACTS_MAX_BYTES: String(v.artifactsMaxBytes),
      ...TMP(v, home),
    }),
  },
  // The address of every request-only service (`lazy-services.mjs`): it starts one on its first request through the lazy guard's socket and stops it after an idle period. It is told its targets, as computed
  // from the tenant here, so a port set in the tenant file reaches it like any other service's; how long a service may idle is `VERA_LAZY_IDLE_MINUTES` (compose.yml).
  activator: { image: "services", script: "src/services/activator/server.mjs", env: (v) => ({ VERA_LAZY_TARGETS: JSON.stringify(lazyTargets(v, enabledServices(v))) }) },
  // The Settings area's apply path. It listens on loopback like every service; the compose service block gives it the daemon's
  // socket and the product's host copy (docs/develop/architecture.md, "What holds the Docker socket").
  settings: {
    image: "services",
    script: "src/services/settings/service.mjs",
    args: (v) => ["--port", String(v.ports.settings)],
    // Mongo too: the repositories projects link and people's GitHub sign-ins are kept in the head's database (`repositories.mjs`).
    env: (v, home) => ({ VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}`, ...mongoEnv(v), ...TMP(v, home) }),
  },
  // The secrets broker: the one process that opens the value of a machine key and hands it out as a short-lived lease. Its own state (the ledger of leases, its audit chain) is under the services' home;
  // the vault key, the credentials and the tenant are mounted read-only (compose.yml). It listens on the host's loopback for the Settings service and dispatch, which hold its key.
  "secrets-broker": { image: "services", script: "src/services/secrets-broker/service.mjs", env: (v, home) => ({ VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}`, BROKER_PORT: String(v.ports.secretsBroker), ...TMP(v, home) }) },
  // The gate between every agent and Hindsight. It reads the real key and the head's key from the credentials it is given, never from its command line.
  "memory-gate": { image: "services", script: "src/services/memory-gate/server.mjs", args: (v) => ["--port", String(v.ports.memoryGate)], push: true },
  // It reads the spend ledger and which accounts still exist from the head's database.
  "budget-guard": { image: "services", script: "src/services/budget-guard/budget-guard.mjs", env: mongoEnv, push: true },
  // Vera Code's service (docs/develop/servers/code.md): loopback only, its claims and queue under the services' home.
  code: { image: "services", script: "src/services/code/server.mjs", args: (v) => ["--port", String(v.ports.code)], env: (v, home) => ({ VERA_STATE_DIR: `${home}/.local/state/vera/${v.tenant}/code`, ...TMP(v, home) }) },
  // The installation's own check, once a minute. It asks the daemon for the project's containers through a read-only guard of its own (compose.yml), judges them with `doctor`'s
  // rules, probes the connectors that declare a healthcheck, and pushes the owner through the push directory and key the other pushers hold. It runs no coding agent.
  "self-monitor": { image: "services", script: "src/cli/bin/veractl.mjs", args: (v) => ["self-monitor", "--tenant", v.tenant], push: true },
};

/**
 * The containers of the servers an install hosts (`hosted` on a server of the tenant file, `src/tenant/hosted-servers.mjs`). Third parties' images, so no
 * `run-service.mjs` entry, like the subscription proxy: this table is what `deploy/compose/compose.yml` must say about each one (profile, image, what it
 * publishes, where its state is), and `service-spec.test.mjs` fails when the file and the table disagree, the same way it does for the other services.
 *
 * `publishes` is the loopback address a container with its own network publishes (`ports:`); `network: "host"` is one that binds a loopback port itself. `imageVar` is the
 * install setting that may name another image (compose.yml writes `${VAR:-image}`). `state` is the container path of the mount that holds what the person would lose with
 * it: a named volume or a directory of the install's data, never a path of the box.
 */
export const HOSTED_CONTAINERS = {
  "gws-accounts": { kind: "google-workspace", profile: HOSTED_PROFILES["google-workspace"], image: GWS_IMAGE, network: "host", publishes: [], state: "/app/store_creds" },
  openwa: { kind: "openwa", profile: HOSTED_PROFILES.openwa, image: OPENWA_IMAGE, publishes: [`127.0.0.1:${OPENWA_PORT}:${OPENWA_PORT}`], state: "/app/data" },
  // telegram-mcp is on a network of its own with the gate and publishes nothing: upstream's HTTP transport has no authentication, so the gate is the one door.
  "telegram-mcp": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: TELEGRAM_IMAGE, imageVar: "VERA_TELEGRAM_IMAGE", publishes: [], state: "/app/data" },
  // The gate is the same Caddy image the install's proxy runs.
  "telegram-gate": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: "caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d", imageVar: "VERA_PROXY_IMAGE", publishes: [`127.0.0.1:${TELEGRAM_PORT}:${TELEGRAM_PORT}`], state: null },
  // The idle container the Settings area runs the Telegram sign-in in (`sidecars/telegram/pair.py`): the server's own image and volume, nothing published.
  "telegram-login": { kind: "telegram", profile: HOSTED_PROFILES.telegram, image: TELEGRAM_IMAGE, imageVar: "VERA_TELEGRAM_IMAGE", publishes: [], state: "/app/data" },
};

/**
 * The one container of the install that is neither a service of `SERVICES` nor a third party's: the forwarder that publishes Hindsight on the host's loopback when the tenant asks
 * (`memory.loopbackPorts`). It runs the services image (`src/install/tcp-forward.mjs`), sits on the memory bridge at a fixed address, and publishes only `127.0.0.1` ports; like
 * the hosted containers it is a row here that `deploy/compose/compose.yml` must agree with (`loopback.test.mjs`).
 */
export const LOOPBACK_CONTAINERS = {
  [HINDSIGHT_LOOPBACK.service]: { profile: HINDSIGHT_LOOPBACK.profile, imageVar: "VERA_SERVICES_IMAGE", image: "vera-services:latest", address: HINDSIGHT_LOOPBACK.address, publishes: [`127.0.0.1:\${VERA_HINDSIGHT_LOOPBACK_API:-8888}:${HINDSIGHT_LOOPBACK.forwards.api}`, `127.0.0.1:\${VERA_HINDSIGHT_LOOPBACK_UI:-9999}:${HINDSIGHT_LOOPBACK.forwards.ui}`] },
};

/** The Google OAuth client files of the tenant's hosted accounts: the one credential `gws-accounts` is given (each its own file, never a `credentials:` entry, so the head's `secrets.env` never holds them). */
const googleClientFiles = (t) => hostedOf(t, "google-workspace").map((server) => ({ file: server.hosted.clientFile }));

// What a service is given of the credentials directory: its own copy of exactly these files, never the directory (`render-compose.mjs` writes
// `<state>/svc/<service>/credentials/<tenant>/<file>`, compose mounts it read-only where the service looks for them). A credential is named by ref
// (the file it resolves to is the tenant's), or by file name for the two that are not `credentials:` entries.
const MODEL_REFS = ["ANTHROPIC_API_KEY", "ANTHROPIC_ENDPOINT_URL"];
const inboxRefs = (t) => (t.inbox?.senders ?? []).map((s) => s.tokenRef);
const modelRefs = (t) => MODEL_REFS.filter((ref) => ref in t.credentials);
/**
 * What a service that does a job for one person calls a provider with (`providers/person-jobs.mjs`): the model is the person's, so it may
 * be on any provider. Every API key provider's credential (a bedrock one's is an AWS key only the secrets broker reads) and, where a plan is
 * a provider, the proxy's client key. Never the proxy's management key: the Settings service says which accounts are the person's.
 */
const personRefs = (t) => [
  ...t.models.providers.filter((provider) => provider.kind !== "bedrock" && credentialOf(provider)).map((provider) => credentialOf(provider)),
  ...(t.models.providers.some((provider) => provider.kind === "subscription") ? [{ file: API_KEY_FILE }] : []),
];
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

/** @type {Record<string, (tenant: import("../tenant/tenant.mjs").Tenant) => (string | { file: string })[]>} */
export const SERVICE_CREDENTIALS = {
  // The master secret too, for a tenant on the container browser: the handoff opens a profile's screen with that profile's own derived key.
  escalation: (t) => ["DISPATCH_API_KEY", ...inboxRefs(t), ...modelRefs(t), ...[masterFile(t)].filter(Boolean)],
  "browser-broker": (t) => [masterFile(t)].filter(Boolean),
  "browser-live": (t) => [masterFile(t)].filter(Boolean),
  // Not the Settings key: a job done for one person asks Settings what that person may run it on with the service's own bearer (`WEBSEARCH_API_KEY`, which Settings accepts on those two reads)
  // and the person's identity as the head signed it, forwarded unchanged.
  websearch: (t) => ["WEBSEARCH_API_KEY", ...personRefs(t), ...(t.features.codeReader || t.features.planning ? [{ file: MODEL_RELAY_KEY_FILE }] : [])],
  // Not the Settings key, which would let it sign the owner's identity: the skills service holds no credential of the signed-in person. It asks Settings with its own bearer (`SKILLS_API_KEY`).
  skills: (t) => ["SKILLS_API_KEY", "MONGO_PASSWORD", ...modelRefs(t), ...personRefs(t)],
  watch: (t) => ["WATCH_API_KEY", ...inboxRefs(t)],
  pages: () => ["PAGES_API_KEY"],
  // The notes on quiet project chats are a model job done for the person whose chat it is (`src/services/projects/pass.mjs`), so it holds what such a job needs.
  projects: (t) => ["PROJECTS_API_KEY", "MONGO_PASSWORD", ...modelRefs(t), ...personRefs(t)],
  // Its own bearer, the database and the key of the model relay (which judges what a proposal repeats on the board): what it files
  // on a tracker goes through the head, as the plan's person.
  planning: () => ["PLANNING_API_KEY", "MONGO_PASSWORD", { file: MODEL_RELAY_KEY_FILE }],
  // Its own bearer, which the access service also takes from it, and the key of the model relay (`repo_research`, websearch/model-relay.mjs):
  // no GitHub key, no person's token and no provider's key is ever on its disk. With checks on it also asks the workspace service to run them,
  // with a key that opens that route and nothing else.
  "code-reader": (t) => ["CODE_READER_API_KEY", { file: MODEL_RELAY_KEY_FILE }, ...(t.features.codeChecks ? [{ file: CHECK_KEY_FILE }] : [])],
  workspace: (t) => ["WORKSPACE_API_KEY", ...(t.features.codeChecks ? [{ file: CHECK_KEY_FILE }] : [])],
  "routine-notify": (t) => [...inboxRefs(t), "MONGO_PASSWORD"],
  // The operator key (`artifacts-operator.token`, beside the bearer key's file, docs/develop/servers/artifacts.md) is no declared credential, so it is a file by name: the service is given its own
  // copy when the credential root has one (a devbox's, carried by a move; the owner's own tools hold the same value) and starts with the operator key off, logged, when it has none.
  artifacts: () => ["ARTIFACTS_API_KEY", { file: "artifacts-operator.token" }],
  // The guard reads each plan account's windows through the subscription proxy: its management key, a file the render makes under the credential root.
  "budget-guard": (t) => ["MONGO_PASSWORD", ...modelRefs(t), ...(t.features.subscriptionProxy ? [{ file: MANAGEMENT_KEY_FILE }] : [])],
  settings: () => [],
  // Not a credential of the tenant: the broker's service key is a file of the state directory (`broker.key`, made by `render`) and the keys' values are read from the whole credentials folder (compose.yml mounts it read-only).
  "secrets-broker": () => [],
  // The app credentials of the trackers Vera Code is installed in and the tokens of its projects' repositories, and nothing else.
  code: (t) => [...t.code.installations.flatMap(({ app }) => appCredentials(app)), ...t.code.projects.map((entry) => entry.credential), ...(t.code.githubApp ? [t.code.githubApp.privateKey] : []), ...(t.servers.some(isCodeService) ? ["CODE_API_KEY"] : []), { file: CODE_KEY_FILE }],
  // None: it asks the broker for a key as the person's sandbox, with the broker's service key, and never holds a value for longer than one request.
  "sandbox-egress": () => [],
  // None: it forwards bytes and asks the guard to start and stop containers.
  activator: () => [],
  // The header keys of the servers it probes with a real call (`doctor`'s server check, `probedServers`).
  // And of the connectors whose tools it lists against their rules (`shared/tool-watch.mjs`).
  "self-monitor": (t) => [...new Set([...probedServers(t), ...t.servers.filter(isListable)].map((server) => server.auth.ref))],
  "gws-accounts": googleClientFiles,
  // The gate's process pays for the work on a person's archive on what that person may use (`src/services/memory-gate/payer.mjs`): every provider's key and, with a plan, the
  // proxy's client key, as for any job done for one person. It also serves the relay Hindsight reaches it through; with the installation's memory model on a plan it reads which
  // accounts are given to the memory role (the proxy's management key).
  "memory-gate": (t) => {
    const plan = providerOfRef(t, t.models.routing.memoryAgent)?.kind === "subscription";
    const person = t.features.memory ? personRefs(t) : [];
    return ["HINDSIGHT_API_KEY", ...(t.features.skills ? ["SKILLS_API_KEY"] : []), { file: MEMORY_GATE_KEY_FILE }, ...person,
      ...(plan && !person.some((ref) => ref.file === API_KEY_FILE) ? [{ file: API_KEY_FILE }] : []), ...(plan ? [{ file: MANAGEMENT_KEY_FILE }] : [])];
  },
};

/**
 * `{ file, ref?, target }` for each credential file a service is given; `ref` is the credential's name when it is a `credentials:` entry (the vault's additional data is `<tenant>/<ref>`),
 * and `target` is where the service's copy goes, relative to the directory the service resolves credentials under (`VERA_CLIENTS_DIR`): `<tenant>/<file>` for a plain name, and a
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
  // A bedrock provider's credential is the long AWS key, which only the secrets broker opens: whatever name it has and whatever helper above would hand that name to a service, no service is given it.
  const files = new Set();
  for (const entry of wanted) {
    if (typeof entry === "object") { files.add(entry.file); continue; }
    const ref = tenant.credentials[entry];
    if (typeof ref === "string") files.add(ref);
  }
  const longKey = tenant.credentials?.[bedrockCredentialRef(tenant)];
  if (typeof longKey === "string") files.delete(longKey);
  return [...files].sort();
}

/**
 * The blocks of the tenant file a service reads once, when it starts, beyond the credential files it is given (`SERVICE_CREDENTIALS`). `up -d` recreates a container only when its
 * compose definition changed, so `render-compose.mjs` folds each of these, with the content of the service's credential copies, into one digest the service carries as a label
 * (`com.vera.inputs`, compose.yml): a service whose input changed is started again by the next `up`, and one whose input did not is left running. The docker guards are compose services with no
 * `SERVICES` row: the browser guard and the settings guard build their policy from `containerBrowser`.
 */
export const TENANT_INPUTS = {
  escalation: ["containerBrowser"],
  "browser-broker": ["containerBrowser"],
  "browser-live": ["containerBrowser"],
  // Its limits, the port of the Settings service it asks for access and for a person's model, the language of its reports, and whether it offers checks.
  "code-reader": ["codeReader", "settings", "locale", "features"],
  settings: ["containerBrowser"],
  "docker-guard": ["containerBrowser"],
  "docker-guard-settings": ["containerBrowser"],
  // The caps a run is held to (`workspace.jobs`) and the image (`sandbox`) are read once, when the service and its guard start.
  workspace: ["workspace", "sandbox", "desktop"],
  code: ["code"],
  // Which parts it works with (the drawings, Vera Code) and the language of its questions are read once, when it starts.
  planning: ["features", "codeReader", "artifacts", "locale", "domain"],
  "docker-guard-sandbox": ["workspace", "sandbox", "desktop"],
  // The installation's own names (`domain`, `domainAliases`), which no run reaches, and the registries a check reads are read once, when it starts.
  "sandbox-egress": ["domain", "domainAliases", "workspace"],
  // Its targets: which request-only services the tenant runs (`features`) and the address of each (the `servers` entries, the `artifacts` block).
  activator: ["features", "servers", "artifacts"],
  // The memory relay's model (a plan's accounts or a Bedrock model, `model-relay.mjs`) is read once, when the gate starts: `INPUT_DIGESTS` below holds the part of `models` it reads.
};

/**
 * Inputs a service reads that are less than a whole block of the tenant file, as a function of the tenant: the digest takes its result. The memory gate's relay reads the memory model and the
 * provider that model sits on (`models.routing.memoryAgent` and that provider's entry), so a memory model moved onto Bedrock starts the relay with the next `up`, and a price, another provider
 * or any other change of `models` (a price, a model list) leaves the gate running.
 */
export const INPUT_DIGESTS = {
  "memory-gate": (tenant) => {
    const ref = tenant.models?.routing?.memoryAgent ?? null;
    const { id, kind, service, region, credential, inferenceProfileArn, guardrail } = providerOfRef(tenant, ref) ?? {};
    return { memoryAgent: ref, provider: { id, kind, service, region, credential, inferenceProfileArn, guardrail } };
  },
};

/** Every compose service that carries the inputs label: the product's services and the guards. */
export const INPUT_SERVICES = [...new Set([...Object.keys(SERVICES), ...Object.keys(TENANT_INPUTS), ...Object.keys(INPUT_DIGESTS)])];

/** The variable `compose.env` carries a service's inputs digest in, and compose.yml's label reads. */
export const inputsVarOf = (name) => `VERA_INPUTS_${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * The values the services are given for this tenant.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ clientsDir: string }} where
 */
export function serviceValues(tenant, { clientsDir }) {
  const v = mergeValues({ clientsDir }, tenant);
  // The database password's file, as the service sees it (`<clients dir>/<tenant>/<file>`: the copy `render-compose.mjs` gives it), when the tenant has one.
  const pw = tenant.credentials?.MONGO_PASSWORD;
  if (typeof pw === "string") v.mongoPasswordFile = `${clientsDir}/${tenant.id}/${pw}`;
  return v;
}

/**
 * The compose services this tenant runs: one per enabled row of `service-values.mjs`'s `SERVICE_FEATURE`, without the ingress
 * (the `proxy` service), in the table's order.
 *
 * @param {ReturnType<typeof serviceValues>} values
 * @returns {string[]}
 */
export function enabledServices(values) {
  const out = [];
  for (const [name, flag] of Object.entries(SERVICE_FEATURE)) {
    if (flag !== null && values.features[flag] === false) continue;
    if (!SERVICES[name]) throw new Error(`install: service ${name} has no container definition: add "${name}" to SERVICES in src/install/service-spec.mjs`);
    out.push(name);
  }
  return out;
}

/**
 * The command and environment of one service.
 *
 * @param {string} name
 * @param {ReturnType<typeof serviceValues>} values
 * @param {{ repo: string, home: string, node?: string }} where
 * @returns {{ image: "services", command: string[], env: Record<string, string>, docker: boolean, schedule?: import("./schedule.mjs").Schedule }}
 */
export function serviceSpec(name, values, { repo, home, node = "node" }) {
  const def = SERVICES[name];
  if (!def) throw new Error(`install: no service called "${name}" (have: ${Object.keys(SERVICES).join(", ")})`);
  const env = Object.fromEntries(Object.entries(def.env?.(values, home) ?? {}).filter(([, value]) => value !== undefined).map(([k, value]) => [k, String(value)]));
  return {
    image: def.image,
    command: [def.interpreter ?? node, `${repo}/${def.script}`, ...(def.args?.(values) ?? [])],
    env,
    docker: def.docker === true,
    push: def.push === true,
    ...(SCHEDULES[name] ? { schedule: SCHEDULES[name] } : {}),
  };
}
