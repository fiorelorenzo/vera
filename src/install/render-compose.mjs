// What `veractl render` adds for the compose installation:
//
//   compose.env   the interpolation variables the service block of `deploy/compose/compose.yml` reads: where the
//                 box's home, the tenant and the credentials are, which images run, the Docker group, and the
//                 compose profiles (one per enabled service, plus the ingress) that decide what starts
//   caddy/Caddyfile   the proxy's configuration, for ingress kinds `acme`, `internal` and `private`
//   hindsight.env Hindsight's own configuration (its API key and the tenant's memory model with that provider's key, 0600), for a tenant with memory
//   memory-map.env the URL of an outside memory database for the map service (0600), only for a tenant that names one
//
// The pure parts (`composeProfileLines`, `profilesFor`) are tested on their own; `renderComposeProfile` is the one
// function that writes.
import { embeddingIsLocal } from "../services/memory-gate/embedding-model.mjs";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCredentialPath } from "../render/render-env.mjs";
import { configHome, subscriptionProxyPort } from "../tenant/install.mjs";
import { proxyConfig } from "../providers/subscription-proxy.mjs";
import { MEMORY_SOCKETS_ENV, SANDBOX_SOCKETS_ENV, ensureSocketDirs, socketDirsOf } from "../shared/sockets.mjs";
import { renderCaddyfile } from "./caddy.mjs";
import { identityStamp } from "./identity-stamp.mjs";
import { ASKING_SERVICES, askedRefs } from "../secrets/asked-names.mjs";
import { HOSTED_CONTAINERS, INPUT_SERVICES, INPUT_DIGESTS, SERVICES, TENANT_INPUTS, credentialEntriesOf, enabledServices, inputsVarOf, serviceValues } from "./service-spec.mjs";
import { DEFAULT_MONGO_URI, MONGO_USER } from "../shared/mongo-uri.mjs";
import { HINDSIGHT_ENV_FILE, HINDSIGHT_LOOPBACK, HINDSIGHT_RELAY_SERVICE, MEMORY_MAP_ENV_FILE, MEMORY_PAYER_DIR, MEMORY_PAYER_FILE, MEMORY_PAYER_SOURCE, hindsightEnv, loopbackPortsOf, memoryMapEnv, runsHindsight } from "../services/memory-gate/hindsight-compose.mjs";
import { hostedAccounts, hostedOf, telegramAccounts } from "../tenant/hosted-servers.mjs";
import { HEAD_PORT, NEXT_PORT, writeSwitch } from "./update/head-switch.mjs";
import { currentRecord } from "./update/state.mjs";
import { ALLOW_MOVE, settleStamp } from "./update/reembed.mjs";
import { UPDATER_RENDER, halfRestoredDump, halfRestoredWhy, memoryUnsettled, settleDatabase, unsettledWhy } from "./update/database-stamp.mjs";
import { holdsMemoryLock, memoryBusy, removeMoveDump } from "./update/state.mjs";

/**
 * The variables compose.env alone decides: a process that runs `docker compose` for the project drops them from its own environment, where they would outrank the file.
 * The image variables are in it for a second reason: `install.env` is read into a CLI process once, at its start, and an update rewrites that file in the middle of its run, so
 * a process that kept the old release's image names would have compose leave every service on it.
 */
export const COMPOSE_OWNED = ["VERA_DB_AUTH_MODE", "VERA_DB_URI", "VERA_DB_USER", "VERA_DB_PASSWORD", "VERA_SERVICES_IMAGE", "VERA_PROXY_IMAGE", "VERA_SANDBOX_IMAGE", "VERA_DESKTOP_IMAGE", "VERA_DESKTOP_RELEASE_IMAGE", "VERA_RUNNER_IMAGE", "VERA_RUNNER_CHROME_IMAGE", MEMORY_SOCKETS_ENV, SANDBOX_SOCKETS_ENV];
export function withoutOwned(env) {
  const out = { ...env };
  for (const name of COMPOSE_OWNED) delete out[name];
  return out;
}
import { credentialAad, loadVaultKey, readCredential, vaultRingDir, writeFileAtomic } from "../secrets/vault.mjs";
import { ensureServiceKey } from "../secrets/service-key.mjs";
import { ensureCodeKey } from "../services/code/key.mjs";
import { CHECK_KEY_FILE } from "../shared/code-check.mjs";
import { MODEL_RELAY_KEY_FILE } from "../services/websearch/model-relay.mjs";
import { askKeyFile, askKeysDir, ensureAskKey, ensureBrokerKey, ensureSandboxEgressKey, ensureSandboxJobsKey, readBrokerKey } from "../secrets/broker-key.mjs";
import { loadInstallEnv, settingsSource } from "../tenant/install.mjs";

/**
 * A short digest of the Google accounts a tenant hosts: each one's name, port, address and the content of its OAuth client file. It names nothing secret (a SHA-256 cut to 16 hex characters of text
 * that includes a client's secret, which is long and random), and it moves whenever a container started on the old accounts would be running the wrong ones.
 */
export function gwsAccountsDigest(tenant, { clientsDir }) {
  const hash = createHash("sha256");
  for (const { name, port, clientFile, email } of hostedAccounts(tenant)) {
    hash.update(JSON.stringify([name, port, clientFile, email ?? null]));
    let content;
    try {
      content = readCredential(resolveCredentialPath(clientsDir, tenant, clientFile), { aad: credentialAad(tenant.id, clientFile), tenant });
    } catch (err) {
      content = err?.code === "ENOENT" ? "\0missing" : "\0unreadable";
    }
    hash.update(`\0${content}`);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * A short digest of what a service reads once when it starts: the content of each credential file it is given and the blocks of the tenant file it reads (`TENANT_INPUTS`).
 * It names nothing secret (a SHA-256 cut to 16 hex characters). A service carries it as a label (compose.yml), so a credential replaced or a block changed makes the next `up -d` start exactly the
 * services that read it, and a file the service is not given moves nothing of its. What a service asks the broker for is not among them: a new value is its next ask's.
 */
export function serviceInputsDigest(name, tenant, { clientsDir, configDir, outDir }) {
  const hash = createHash("sha256");
  const keys = configDir ? identityStamp(name, tenant.id, configDir) : "";
  if (keys) hash.update(`identity\0${keys}\0`);
  const asked = askedRefs(name, tenant);
  // The service's key to the broker is a file mounted by itself: one made again is a new file, which only a container started again reads.
  if (asked.length && outDir) hash.update(`ask\0${readBrokerKey(askKeyFile(outDir, name)) ?? "\0missing"}\0`);
  for (const { file, ref, target } of credentialEntriesOf(name, tenant)) {
    if (asked.includes(ref)) continue;
    let content;
    try {
      content = readCredential(resolveCredentialPath(clientsDir, tenant, ref ? tenant.credentials[ref] : file), { aad: credentialAad(tenant.id, ref ?? file), tenant });
    } catch (err) {
      content = err?.code === "ENOENT" ? "\0missing" : "\0unreadable";
    }
    hash.update(`${JSON.stringify(target)}\0${content}\0`);
  }
  for (const key of TENANT_INPUTS[name] ?? []) hash.update(`${key}\0${JSON.stringify(tenant[key] ?? null)}\0`);
  if (INPUT_DIGESTS[name]) hash.update(`\0${JSON.stringify(INPUT_DIGESTS[name](tenant))}\0`);
  return hash.digest("hex").slice(0, 16);
}

/**
 * A short digest of the Python of a folder of `sidecars/`, which a third party's image runs from a mount: compose does not look at mounted files, so its container
 * carries this as a label and is made again when an update changes the code.
 */
export function sidecarDigest(name, dir = fileURLToPath(new URL(`../../sidecars/${name}`, import.meta.url))) {
  const hash = createHash("sha256");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".py")).sort()) hash.update(`${file}\0`).update(readFileSync(join(dir, file))).update("\0");
  return hash.digest("hex").slice(0, 16);
}

/**
 * A short digest of what the Telegram gate routes: each account's port and the names of the environment variables that hold its bearers (never a bearer). The Caddyfile is a bind-mounted file, which compose
 * does not look at, so the gate carries this as a label and is started again when a person's account is added or removed.
 */
export function telegramGateDigest(tenant) {
  return createHash("sha256").update(JSON.stringify(telegramAccounts(tenant).map(({ port, tokenVar, userTokenVar }) => [port, tokenVar, userTokenVar]))).digest("hex").slice(0, 16);
}

/** A short digest of the subscription proxy's config as this release renders it, its two keys left out (the proxy takes a new key with no restart). */
const proxyConfigDigest = (port) => createHash("sha256").update(proxyConfig({ port, apiKey: "-", managementKey: "-" })).digest("hex").slice(0, 16);

/**
 * The digest of what the public door routes, the proxy's Caddyfile. It is a bind-mounted file, which compose does not look at, so the container carries this as
 * a label and is started again when a route is added or removed. Null when the project runs no proxy.
 */
export function routesDigest(tenant) {
  const kind = tenant.deploy?.ingress?.kind ?? "acme";
  return PROXY_KINDS.includes(kind) ? { variable: "VERA_PROXY_DIGEST", digest: createHash("sha256").update(renderCaddyfile(tenant)).digest("hex").slice(0, 16) } : null;
}

/**
 * The image sandbox runs execute in (`VERA_SANDBOX_IMAGE`): the tenant's own (`sandbox.image`), else the release's, the Chrome variant when `sandbox.chrome` asks for it. The release's is what an
 * update names in the environment of its render (`VERA_SANDBOX_IMAGE_REF`, `VERA_SANDBOX_CHROME_IMAGE_REF`, as the installer's), else what the installation's release record holds. Empty when the
 * release names none: a run is then refused and says so.
 */
export function sandboxImageOf(tenant, { env, outDir }) {
  if (tenant.sandbox?.image) return tenant.sandbox.image;
  const chrome = tenant.sandbox?.chrome === true;
  const named = chrome ? env.VERA_SANDBOX_CHROME_IMAGE_REF : env.VERA_SANDBOX_IMAGE_REF;
  if (named) return named;
  const recorded = outDir ? currentRecord({ state: outDir, installEnv: {} }).images?.[chrome ? "sandbox-chrome" : "sandbox"] : null;
  if (recorded) return recorded;
  // With no release, the one the installer found `docker load`ed and wrote in install.env (there is no Chrome variant of it).
  if (chrome) return "";
  const installed = { ...env };
  loadInstallEnv(installed);
  return installed.VERA_LOADED_SANDBOX_IMAGE ?? "";
}

/**
 * The desktop's image: `VERA_DESKTOP_IMAGE`, what a desktop is made of, only where `features.desktop` is on (one built or loaded and named in
 * `install.env`, else the release's), and `VERA_DESKTOP_RELEASE_IMAGE`, the release's whatever the switch says, which the Settings service's
 * guard may pull: it is running already when somebody turns desktops on.
 */
export function desktopImageLines(tenant, { env, outDir }) {
  // Read from install.env too: an apply from Settings renders with an environment of its own.
  const installed = { ...env };
  loadInstallEnv(installed);
  const release = env.VERA_DESKTOP_IMAGE_REF ?? (outDir ? currentRecord({ state: outDir, installEnv: {} }).images?.desktop : undefined);
  const named = installed.VERA_DESKTOP_IMAGE_REF ?? release;
  return [...(release ? [`VERA_DESKTOP_RELEASE_IMAGE=${release}`] : []), ...(tenant.features.desktop && named ? [`VERA_DESKTOP_IMAGE=${named}`] : [])];
}

/**
 * The run images the code service names to a runner (`VERA_RUNNER_IMAGE`, `VERA_RUNNER_CHROME_IMAGE`), from the release as `sandboxImageOf` reads the sandbox's. Only the paired machines pull
 * them. A tenant's own (`code.image`) is read by the service itself.
 */
export function runnerImageLines({ env, outDir }) {
  const record = outDir ? currentRecord({ state: outDir, installEnv: {} }).images : null;
  return [["VERA_RUNNER_IMAGE", env.VERA_RUNNER_IMAGE_REF ?? record?.runner], ["VERA_RUNNER_CHROME_IMAGE", env.VERA_RUNNER_CHROME_IMAGE_REF ?? record?.["runner-chrome"]]].flatMap(([name, ref]) => (ref ? [`${name}=${ref}`] : []));
}

/** The access kinds served by the project's own proxy. */
const PROXY_KINDS = ["acme", "internal", "private"];

/** The images an install runs when `install.env` names none. A box that installed from a registry names the exact tags. */
export const DEFAULT_IMAGES = {
  VERA_SERVICES_IMAGE: "vera-services:latest",
  // Pinned by digest, tag kept for the reader: a moved tag changes nothing here (a new pin is a change to this file).
  VERA_PROXY_IMAGE: "caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d",
};

/**
 * The compose profiles a tenant on the compose profile turns on: one per enabled service, `browser-broker` bringing its
 * guard with it (same profile), and the ingress service its `deploy.ingress.kind` asks for.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {ReturnType<typeof serviceValues>} values
 * @returns {string[]}
 */
export function profilesFor(tenant, values) {
  const profiles = enabledServices(values);
  // The memory gate's own Hindsight is a service of the project with no `run-service.mjs` (a third party's image), started with the gate.
  // The relay is how Hindsight reaches the gate: who pays for a person's archive, and the installation's model on a plan or on Bedrock.
  if (values.features.memory && runsHindsight(tenant)) profiles.push("hindsight", HINDSIGHT_RELAY_SERVICE.profile);
  // The opt-in publication of that Hindsight on the host's loopback.
  if (loopbackPortsOf(tenant) && profiles.includes("hindsight")) profiles.push(HINDSIGHT_LOOPBACK.profile);
  const kind = tenant.deploy.ingress?.kind ?? "acme";
  if (PROXY_KINDS.includes(kind)) profiles.push("proxy");
  return profiles;
}

/**
 * The `compose.env` lines the compose profile adds.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ home: string, tenantDir: string, clientsDir: string, env: NodeJS.ProcessEnv, values: ReturnType<typeof serviceValues> }} where
 * @returns {{ lines: string[], profiles: string[] }} `profiles` for the caller to merge into `COMPOSE_PROFILES`.
 */
export function composeProfileLines(tenant, { home, tenantDir, clientsDir, env, values, outDir, data }) {
  const image = (name) => env[name] ?? DEFAULT_IMAGES[name];
  // The services' home is not the administrator's (docker-compose.yml, "Two homes"): `VERA_SVC_HOME` from the box's install settings, else the
  // directory called `home` beside the administrator's.
  const svcHome = env.VERA_SVC_HOME ?? join(dirname(home), "home");
  const root = env.VERA_ROOT || dirname(home);
  const sockets = socketDirsOf(root);
  const lines = [
    `VERA_HOME=${home}`,
    // The root the installation lives under (`<root>/admin` is the administrator's home): the Settings guard names it as the one directory an updater container may mount.
    `VERA_ROOT=${root}`,
    // The directories of Unix sockets the services listen in and the containers are given; the settings guard names them as bind roots, never the whole root.
    `${MEMORY_SOCKETS_ENV}=${sockets.memory}`,
    `${SANDBOX_SOCKETS_ENV}=${sockets.sandbox}`,
    `VERA_SVC_HOME=${svcHome}`,
    `VERA_CONFIG_HOME=${configHome(env, home)}`,
    `VERA_TENANT_ID=${tenant.id}`,
    `VERA_TENANT_DIR=${tenantDir}`,
    `VERA_CLIENTS_DIR=${clientsDir}`,
    ...Object.keys(DEFAULT_IMAGES).map((name) => `${name}=${image(name)}`),
  ];
  // The group that owns the daemon's socket, for the two services that open it (`group_add`). Absent, compose.yml's default
  // is root's group, which is the right answer on a box whose socket is root:root and the wrong one elsewhere: so say so
  // in the file rather than guess.
  if (env.DOCKER_GID) lines.push(`DOCKER_GID=${env.DOCKER_GID}`);
  // Where the settings are kept and changed (`install.env`; the file unless it says the database): the head reads it too.
  if (settingsSource(env) === "database") lines.push("VERA_SETTINGS_SOURCE=database");
  // How long a request-only service may go without a request before the activator stops it (`install.env`; compose.yml defaults to 15, and 0 never stops one).
  if (env.VERA_LAZY_IDLE_MINUTES !== undefined && env.VERA_LAZY_IDLE_MINUTES !== "") {
    if (!/^\d{1,5}$/.test(env.VERA_LAZY_IDLE_MINUTES)) throw new Error(`VERA_LAZY_IDLE_MINUTES is ${JSON.stringify(env.VERA_LAZY_IDLE_MINUTES)}: a whole number of minutes, 0 or more (0 never stops a service)`);
    lines.push(`VERA_LAZY_IDLE_MINUTES=${env.VERA_LAZY_IDLE_MINUTES}`);
  }
  // The head's report of queries that name no owner, and the refusing of them (`install.env`; both off unless `true`; docs/operate/running.md). What is refused
  // is reported too. The report is kept with the logs, over a new container. Read from install.env too: an apply from Settings renders with an environment of its own.
  const owners = { ...env };
  loadInstallEnv(owners);
  for (const name of ["VERA_OWNER_REPORT", "VERA_OWNER_REFUSE"]) {
    if (owners[name] && owners[name] !== "true" && owners[name] !== "false") throw new Error(`${name} is ${JSON.stringify(owners[name])} in install.env: true or false`);
  }
  if (owners.VERA_OWNER_REPORT === "true" || owners.VERA_OWNER_REFUSE === "true") lines.push("VERA_HEAD_OWNER_REPORT=/app/api/logs/owner-report.jsonl");
  if (owners.VERA_OWNER_REFUSE === "true") lines.push("VERA_HEAD_OWNER_REFUSE=true");
  const sandboxImage = tenant.features.workspace ? sandboxImageOf(tenant, { env, outDir }) : "";
  if (sandboxImage) lines.push(`VERA_SANDBOX_IMAGE=${sandboxImage}`);
  lines.push(...desktopImageLines(tenant, { env, outDir }));
  if (tenant.features.code) lines.push(...runnerImageLines({ env, outDir }));
  lines.push(...mongoAuthLines(tenant, { clientsDir, outDir, data }));
  const loopback = loopbackPortsOf(tenant);
  if (loopback) lines.push(`VERA_HINDSIGHT_LOOPBACK_API=${loopback.api}`, `VERA_HINDSIGHT_LOOPBACK_UI=${loopback.ui}`);
  // The extension is read when Hindsight starts, and compose does not look at a mounted file: its digest is a label of the container.
  if (runsHindsight(tenant)) lines.push(`VERA_INPUTS_HINDSIGHT=${createHash("sha256").update(readFileSync(MEMORY_PAYER_SOURCE)).digest("hex").slice(0, 16)}`);
  // The head listens on a port of its own and `head-switch` owns 3080, so that a second head can run beside it while an update is checked (`update/head-switch.mjs`).
  // The next release's head image is named only while an update is in the middle of putting it in place (`<state>/image.next`).
  lines.push(`VERA_HEAD_PORT=${HEAD_PORT}`, `VERA_HEAD_NEXT_PORT=${NEXT_PORT}`);
  const nextImage = outDir && existsSync(join(outDir, "image.next")) ? readFileSync(join(outDir, "image.next"), "utf8").trim() : "";
  if (nextImage) lines.push(`LIBRECHAT_IMAGE_NEXT=${nextImage}`);
  // `up -d` recreates a container only when its definition changed, and the accounts a hosted Google container runs, and the client file of each, are bind-mounted files. The digest of what it
  // was given is a label of the container (compose.yml), so an account added or a client file replaced from the Settings area makes the next `up` start it again on them.
  if (hostedOf(tenant, "google-workspace").length || tenant.servers.some((server) => server.auth?.kind === "oauth-user")) lines.push(`VERA_GWS_CODE_DIGEST=${sidecarDigest("gws")}`);
  if (hostedOf(tenant, "google-workspace").length) lines.push(`VERA_GWS_ACCOUNTS_DIGEST=${gwsAccountsDigest(tenant, { clientsDir })}`);
  if (hostedOf(tenant, "telegram").length) lines.push(`VERA_TELEGRAM_GATE_DIGEST=${telegramGateDigest(tenant)}`, `VERA_TELEGRAM_CODE_DIGEST=${sidecarDigest("telegram")}`);
  const routes = routesDigest(tenant);
  if (routes) lines.push(`${routes.variable}=${routes.digest}`);
  // Vera Code leaves no trace in an installation that does not have it on, not even this line.
  for (const name of INPUT_SERVICES) if ((name !== "code" || tenant.features.code) && (name !== "projects" || tenant.features.projects) && (name !== "code-reader" || tenant.features.codeReader) && (name !== "planning" || tenant.features.planning)) lines.push(`${inputsVarOf(name)}=${serviceInputsDigest(name, tenant, { clientsDir, configDir: configHome(env, home), outDir })}`);
  // The head has no row among the services: its label carries the key it signs with, so a key made again rolls it (`cli/lib/up.mjs`).
  lines.push(`${inputsVarOf("api")}=${serviceInputsDigest("api", tenant, { clientsDir, configDir: configHome(env, home) })}`);
  const profiles = [...profilesFor(tenant, values), "head-switch"];
  // The subscription proxy is a third party's container with no `SERVICES` row: `COMPOSE_PROFILES` gets its profile from `features.subscriptionProxy`
  // (`src/cli/lib/render.mjs`), not from here, and its port is what compose.yml interpolates.
  // The digest of its config is a label of the container: the proxy reads some of it only when it starts, and compose does not look at a mounted file.
  if (tenant.features.subscriptionProxy) lines.push(`VERA_SUBSCRIPTION_PROXY_PORT=${subscriptionProxyPort(env)}`, `VERA_SUBSCRIPTION_PROXY_DIGEST=${proxyConfigDigest(subscriptionProxyPort(env))}`);
  // What compose.yml's healthcheck of the code service asks.
  if (tenant.features.code) lines.push(`VERA_CODE_PORT=${values.ports.code}`);
  // The services that get a credentials directory of their own: every one that runs from the services image.
  const services = profiles.filter((n) => !["proxy", "settings", "hindsight", "head-switch", HINDSIGHT_LOOPBACK.profile, HINDSIGHT_RELAY_SERVICE.profile].includes(n));
  // The hosted Google accounts' container is not one of `SERVICES`, but it is given its own copy of the OAuth client files like one.
  if (hostedOf(tenant, "google-workspace").length) services.push("gws-accounts");
  return { lines, profiles, svcHome, services };
}

/**
 * Mongo's authentication. The compose profile runs the head's database with `--auth` and one user, so a coding agent or a service on the host's
 * network namespace cannot read the conversations without the password (the password is in the head's connection string and in the copies of the three services
 * that read the database, and in no other). It is turned on only for a database that is new, or that this function turned on before: an existing data directory
 * made with `--noauth` has no user, and `--auth` over it would lock the head out, so it keeps `--noauth` until the operator migrates it (docs/self-host/install.md).
 * The decision is remembered in `<state>/mongo-auth`.
 *
 * @returns {string[]} `compose.env` lines: the authenticated ones, or the explicit unauthenticated ones when the tenant has no `MONGO_PASSWORD` credential or the database is an existing one made without.
 */
export function mongoAuthLines(tenant, { clientsDir, outDir, data }) {
  const file = tenant.credentials?.MONGO_PASSWORD;
  // Said explicitly either way, under names of this product's own (`VERA_DB_*`): the head's connection string and Mongo's mode are never left to
  // compose.yml's defaults or to whatever `MONGO_URI` the invoking shell happens to carry (a shell's variable outranks the env file for interpolation).
  const noauth = ["VERA_DB_AUTH_MODE=--noauth", `VERA_DB_URI=${DEFAULT_MONGO_URI}`];
  if (typeof file !== "string" || !outDir || !data) return noauth;
  const marker = join(outDir, "mongo-auth");
  const dbDir = join(data, "mongo");
  const empty = !existsSync(dbDir) || readdirSync(dbDir).length === 0;
  if (!existsSync(marker) && !empty) return noauth;
  const password = readCredential(join(clientsDir, tenant.id, file), { aad: credentialAad(tenant.id, "MONGO_PASSWORD"), tenant });
  if (!password) throw new Error("render: the database password credential MONGO_PASSWORD is empty");
  mkdirSync(outDir, { recursive: true });
  if (!existsSync(marker)) writeFileSync(marker, "mongod runs with --auth and one user (render-compose.mjs, mongoAuthLines)\n");
  const uri = `mongodb://${MONGO_USER}:${encodeURIComponent(password)}@127.0.0.1:27018/LibreChat?authSource=admin`;
  return ["VERA_DB_AUTH_MODE=--auth", `VERA_DB_USER=${MONGO_USER}`, `VERA_DB_PASSWORD=${password}`, `VERA_DB_URI=${uri}`];
}

/** Where the profile's rendered files go under the state directory. */
export const caddyfilePath = (outDir) => join(outDir, "caddy", "Caddyfile");
export const hindsightEnvPath = (outDir) => join(outDir, HINDSIGHT_ENV_FILE);

/** Removes an empty directory that belongs to another user, so that the render makes it as its own. */
export function dropForeignEmpty(dir, uid = process.getuid()) {
  if (existsSync(dir) && statSync(dir).uid !== uid && readdirSync(dir).length === 0) rmdirSync(dir);
}

/** The value of a credential Hindsight is configured with, by its name in the tenant file, opened on the administrator's side. */
export const hindsightCredentials = (tenant, clientsDir) => (ref) => {
  const file = tenant.credentials[ref];
  if (file === undefined) throw new Error(`render: the tenant declares no credential ${ref}, which Hindsight needs`);
  const from = resolveCredentialPath(clientsDir, tenant, file);
  try {
    return readCredential(from, { aad: credentialAad(tenant.id, ref), tenant }).trim();
  } catch (err) {
    throw new Error(`render: the credential ${ref} for Hindsight cannot be read at ${from} (${err?.code ?? err?.message ?? err})`);
  }
};

/**
 * Writes the profile's own rendered files and creates what compose would otherwise create as root: the head's bind
 * sources and the box's scratch directory. Never overwrites a credential.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ outDir: string, home: string, root?: string, data: string, pushState: string, clientsDir: string }} where
 * @returns {string[]} the files written.
 */
export function renderComposeProfile(tenant, { outDir, home, svcHome = join(dirname(home), "home"), root = process.env.VERA_ROOT || dirname(home), data, pushState, clientsDir, services = [], preflight = false, env = process.env }) {
  if (!preflight) {
    removeMoveDump(outDir);
    // A move or a restore of the memory renders what it needs itself; nobody else does until it has finished.
    if (memoryBusy(outDir)) throw new Error("render: a move or a restore of the memory is running: try again when it has finished");
    const unsettled = holdsMemoryLock(outDir) ? null : memoryUnsettled(outDir);
    if (unsettled) throw new Error(`render: ${unsettledWhy(unsettled)}`);
  }
  // Not while an outside database is half put back: what `up` starts after this would read it. The updater, which is putting it back, renders meanwhile.
  const half = !preflight && env[UPDATER_RENDER] !== "1" ? halfRestoredDump(outDir) : null;
  if (half) throw new Error(`render: ${halfRestoredWhy(half)}`);
  const wrote = [];
  // The directories compose bind-mounts are the box's, made by a real render. A preflight (the Settings service asking whether a change renders) makes none of them.
  if (!preflight) {
    // Installations of before this folder was made here have one the daemon made as root, where the search engine could write nothing: an empty one is made again.
    if (tenant.features.meilisearch) dropForeignEmpty(join(data, "meilisearch"));
    // `<state>/settings` holds the Settings service's records; the settings guard mounts it read-only to read the owner's backup directory, and a bind source compose finds missing is made by the daemon, as root.
    for (const dir of [join(data, "images"), join(data, "uploads"), join(data, "exports"), join(data, "logs"), join(data, "mongo"), ...(tenant.features.meilisearch ? [join(data, "meilisearch")] : []), ...(tenant.features.workspace ? [join(data, "workspace")] : []), pushState, join(outDir, "settings"), join(outDir, "self-monitor"), join(outDir, "maintenance"), join(outDir, "tool-watch"), join(outDir, "live")]) mkdirSync(dir, { recursive: true });
    // The skills service, the memory gate and the projects service read the sync's voice -> agent map as one file mounted from here (compose.yml): it exists before the first `up`, or the
    // daemon makes a directory of that name, as root. `{}` is what a first render finds (`render.mjs` reads the same file); the sync fills it in place.
    if (tenant.features.skills || tenant.features.memory || tenant.features.projects) {
      const agents = join(outDir, "agents.json");
      if (!existsSync(agents)) {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(agents, "{}\n");
        chmodSync(agents, 0o644); // the service's user is not the administrator, whatever the administrator's umask
      }
    }
    // The services' home is the installer's to make (`veractl install` does), and the Settings container, which runs this render for a change that needs one, has
    // the administrator's home and not that one: the path is not there to make. It is made on the host by the installer, and the daemon mounts it from there.
    // The memory map mounts three directories of the memory cleanup's state, which must be the services' to write before the daemon would make them as root.
    const cleanup = join(svcHome, ".local", "state", "vera", tenant.id, "memory-cleanup");
    for (const dir of [join(svcHome, ".cache", "tmp"), join(svcHome, ".local", "state"), ...(tenant.features.memory ? [join(cleanup, "themes"), join(cleanup, "marks"), join(cleanup, "map")] : [])]) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        if (!["ENOENT", "EROFS", "EACCES"].includes(error?.code)) throw error;
      }
    }
    // The directories of Unix sockets the services listen in and the agents' containers, Hindsight's relay and the sandbox egress service are given. A bind source the daemon finds missing is made as
    // root, and no service could make a socket in it. The installer and `veractl up` make them too; the Settings container, which has no root to make them in, finds them made.
    try {
      ensureSocketDirs(root);
    } catch (error) {
      if (!["ENOENT", "EROFS", "EACCES"].includes(error?.code)) throw error;
    }
    // The sandbox egress service asks the broker for a person's injected keys with a key of its own (`sandbox-egress.key`, never the service key), which the broker is mounted with too: a file for
    // each mount to name wherever either runs, or compose would make a directory of it as root.
    // The workspace service mints and ends the token of a run that names keys with another (`sandbox-jobs.key`): the broker is mounted with it too.
    // The code service is given its copy of the key the head presents.
    if (tenant.features.code) ensureCodeKey(join(clientsDir, tenant.id));
    // The code reader asks the workspace service to run a check with a key of its own, which opens that and nothing else.
    if (tenant.features.codeChecks) ensureServiceKey(join(clientsDir, tenant.id), CHECK_KEY_FILE);
    // The code reader and the planning service ask the websearch service for model calls with a key of their own, a copy for each.
    if (tenant.features.codeReader || tenant.features.planning) ensureServiceKey(join(clientsDir, tenant.id), MODEL_RELAY_KEY_FILE);
    if (tenant.features.workspace || tenant.features.settings) {
      ensureSandboxEgressKey(outDir);
      ensureSandboxJobsKey(outDir);
    }
    // What the secrets broker is mounted with, which compose would otherwise make as root: its service key (`<state>/broker.key`, never replaced), and the vault's key and the
    // directory of retired keys beside it, read-only into the broker. The vault key is made here as it is at the first sealed value, so the mount has a file to name.
    // Each service that asks the broker for its credentials has a key of its own, in a file for its mount to name, and the broker is mounted with their folder.
    for (const service of Object.keys(ASKING_SERVICES)) if (services.includes(service)) ensureAskKey(outDir, service);
    if (tenant.features.settings) {
      mkdirSync(askKeysDir(outDir), { recursive: true });
      ensureBrokerKey(outDir);
      const vaultEnv = { ...env, VERA_VAULT_KEY_FILE: env.VERA_VAULT_KEY_FILE || join(configHome(env, home), "vault.key") };
      loadVaultKey({ env: vaultEnv, create: true });
      mkdirSync(vaultRingDir(vaultEnv), { recursive: true, mode: 0o700 });
    }
  }
  // While an update is under way the services of the release before still read what they will ask for: their copies stay until it has finished (`dropAskedCopies`).
  for (const r of renderServiceCredentials(tenant, { outDir, clientsDir, services, keepAsked: env[KEEP_ASKED] === "1", retire: [...Object.keys(SERVICES), ...Object.keys(HOSTED_CONTAINERS)] })) wrote.push(join(outDir, "svc", r.service));

  // The door the head is reached at. A render keeps the head the switch points at (an update may have moved it to the next head) and never moves it.
  if (!preflight) writeSwitch(outDir);
  const kind = tenant.deploy.ingress?.kind ?? "acme";
  if (PROXY_KINDS.includes(kind)) {
    const path = caddyfilePath(outDir);
    mkdirSync(join(outDir, "caddy"), { recursive: true });
    writeFileSync(path, renderCaddyfile(tenant));
    wrote.push(path);
  }
  if (runsHindsight(tenant)) {
    // The two keys come from the vault on this side, the administrator's, and reach the container only as the file its `env_file` names: no service of the project mounts the state directory.
    const read = hindsightCredentials(tenant, clientsDir);
    const path = hindsightEnvPath(outDir);
    mkdirSync(outDir, { recursive: true });
    const next = hindsightEnv(tenant, { read, offlineModel: embeddingIsLocal(outDir) });
    // Which database the memory is in, and which model its vectors belong to, are written down before the file can change them, and a render that would configure another is refused
    // (of the model, the update's own render is not). The database first: it reads the other stamp as the sign of a Hindsight rendered before.
    const previousEnv = existsSync(path) ? readFileSync(path, "utf8") : null;
    settleDatabase({ state: outDir, previousEnv, nextEnv: next });
    settleStamp({ state: outDir, previousEnv, nextEnv: next, allowMove: process.env[ALLOW_MOVE] === "1" });
    writeFileSync(path, next, { mode: 0o600 });
    chmodSync(path, 0o600);
    wrote.push(path);
    const mapPath = join(outDir, MEMORY_MAP_ENV_FILE);
    const mapEnv = memoryMapEnv(tenant, { read });
    if (mapEnv === null) rmSync(mapPath, { force: true });
    else {
      writeFileSync(mapPath, mapEnv, { mode: 0o600 });
      chmodSync(mapPath, 0o600);
      wrote.push(mapPath);
    }
    const payerDir = join(outDir, MEMORY_PAYER_DIR);
    mkdirSync(payerDir, { recursive: true });
    chmodSync(payerDir, 0o755);
    writeFileSync(join(payerDir, MEMORY_PAYER_FILE), readFileSync(MEMORY_PAYER_SOURCE));
    chmodSync(join(payerDir, MEMORY_PAYER_FILE), 0o644);
    wrote.push(join(payerDir, MEMORY_PAYER_FILE));
  } else {
    // Memory switched off (or never on): the file with the keys goes with it.
    rmSync(hindsightEnvPath(outDir), { force: true });
    rmSync(join(outDir, MEMORY_MAP_ENV_FILE), { force: true });
    rmSync(join(outDir, MEMORY_PAYER_DIR), { recursive: true, force: true });
  }
  return wrote;
}


/**
 * Each enabled service's own copy of the credential files it uses, under `<state>/svc/<service>/credentials` at the place the service resolves each from (`<tenant>/<file>` for a plain
 * name, a `{ path }` entry's own path beside the tenant's folder), 0600 in 0700 directories,
 * re-synchronised at every render, vault credentials opened on the way (a file a service no longer needs is removed, one that changed is rewritten in place so a running service that
 * has the directory mounted sees it). It touches only the services it is asked about (`services`) and the ones named in `retire` that are not among them (a service
 * the install knows and no longer enables keeps nothing): a directory of any other name under `svc/` is someone else's and stays. The copies are what compose mounts read-only into the service; the originals stay with the administrator.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ outDir: string, clientsDir: string, services: string[], retire?: string[] }} where
 * @returns {{ service: string, files: string[], missing: string[] }[]}
 */
export function renderServiceCredentials(tenant, { outDir, clientsDir, services, retire = [], keepAsked = false }) {
  const root = join(outDir, "svc");
  const report = [];
  for (const service of services) {
    const base = join(root, service, "credentials");
    mkdirSync(join(base, tenant.id), { recursive: true, mode: 0o700 });
    const files = [];
    const missing = [];
    const kept = new Set();
    // What the service asks the broker for is not written for it.
    const asked = keepAsked ? [] : askedRefs(service, tenant);
    for (const { file, ref, target } of credentialEntriesOf(service, tenant)) {
      if (asked.includes(ref)) continue;
      // Where the tenant says the file is (`resolveCredentialPath`, the one place that knows), whatever form its ref has.
      const from = resolveCredentialPath(clientsDir, tenant, ref ? tenant.credentials[ref] : file);
      let value;
      try {
        // A credential an admin typed into the head is a vault envelope on disk: it is opened HERE, on the administrator's side, with the vault key, and the
        // service is given the plain value it has always read. The vault key itself reaches no service.
        // A file given by name (not a `credentials:` entry: a Google account's OAuth client) is sealed under its own name, `<tenant>/<file>`.
        value = `${readCredential(from, { aad: credentialAad(tenant.id, ref ?? file), tenant })}\n`;
      } catch (err) {
        // A file that is not there is reported (the service will say so when it starts); anything else (a vault credential that does not open, an unreadable file)
        // stops the render: a service must never be started on a credential that was silently left out.
        if (err?.code === "ENOENT") { missing.push(file); continue; }
        throw new Error(`render: the credential ${ref ?? file} for the ${service} service cannot be read (${err?.message ?? err})`);
      }
      // Whole to a temp file and renamed over the target: a service that reads it while a render runs sees the old value or the new one, never half.
      writeFileAtomic(join(base, target), value);
      files.push(file);
      kept.add(target);
    }
    pruneCopies(base, "", kept, tenant.id);
    report.push({ service, files, missing });
  }
  // A service that is no longer enabled keeps nothing; a directory nobody named is not this function's to remove.
  for (const old of retire) if (!services.includes(old)) rmSync(join(root, old), { recursive: true, force: true });
  return report;
}

/** The key of each service that asks, made before the digests of what the services start on are taken (`composeProfileLines`), or the next `up` would start them all again. */
export function ensureAskKeys(tenant, { outDir }) {
  for (const service of Object.keys(ASKING_SERVICES)) if (askedRefs(service, tenant).length) ensureAskKey(outDir, service);
}

/** Set on the render of an update under way, and on no other: it writes the asked copies too, for the containers of the release before. */
export const KEEP_ASKED = "VERA_KEEP_ASKED_COPIES";

/** Removes the copies of what the services now ask the broker for, once an update has put the services that ask in place. */
export function dropAskedCopies(tenant, { outDir }) {
  for (const service of Object.keys(ASKING_SERVICES)) {
    const asked = askedRefs(service, tenant);
    for (const { ref, target } of credentialEntriesOf(service, tenant)) if (asked.includes(ref)) rmSync(join(outDir, "svc", service, "credentials", target), { force: true });
  }
}

/** Removes everything under a service's credentials directory that is not a copy it was just given (`kept`, paths relative to it), keeping the tenant's own folder even when empty. */
function pruneCopies(dir, rel, kept, tenantId) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (kept.has(path)) continue;
    if (entry.isDirectory() && (path === tenantId || [...kept].some((k) => k.startsWith(`${path}/`)))) pruneCopies(full, path, kept, tenantId);
    else rmSync(full, { recursive: true, force: true });
  }
}
