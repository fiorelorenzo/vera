// `veractl install`, the one command a machine with nothing but Docker runs. It is idempotent: a second run
// keeps the tenant, every credential and the admin it finds, and brings the project to what the tenant file says.
//
//   1  the box's directories under the root, and a copy of the parts of the product the compose project mounts
//   2  `install.env`: the images and the Docker group (absolute paths only)
//   2b the host: memory, disk and architecture against the preset, and whether the registry, the model endpoints and the embedding model's host answer (`preflight.mjs`, warnings only)
//   3  the tenant directory from the answers (`scaffold.mjs`), a git repository of its own, one commit
//   4  every credential (`secrets.mjs`), the Web Push key pair
//   5  the head's image: the tenant's brand stamped on the base image (`deploy/overlay/build.mjs`)
//   6  the browser image, when the tenant has a browser
//   7  `render`, then the head and its database only
//   8  the first admin, proven by signing in; their id goes into the tenant's inbox, the login into the credentials. With company sign-in there is no
//      password admin: the syncs' own account is made instead (`oidc-accounts.mjs`), and the owner is bound when they first sign in (`veractl auth bind-owner`)
//   9  with memory: Hindsight and the memory gate first, then the banks of the installation's own Hindsight (the owner's archive and the group's, Memory Defense on)
//  10  `up`: render again, every service, sync, restart the head, `doctor`
//
// Everything that touches the machine goes through `io` (`exec`, `fetch`, `log`), so the sequence is tested with fakes and the
// proof against a real Docker daemon uses the same code.
import { browserGateKeyFile, defaultStateDir, readBrowserGateKey } from "../secrets/browser-gate-key.mjs";
import { ensureSocketDirs } from "../shared/sockets.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { ensureAdmin, generatePassword } from "./admin.mjs";
import { ensureSyncAccount } from "./oidc-accounts.mjs";
import { BROWSER_MASTER_FILE, PLACEHOLDER_USER_ID, buildTenant, credentialPlan, presetFeatures, tenantFiles } from "./scaffold.mjs";
import { ensureCredentials, generate, vapidKeyPair, writeSecretFile } from "./secrets.mjs";
import { ensureBanks, installBanks } from "../services/memory-gate/banks.mjs";
import { embeddingOf, hindsightUrlFor, runsHindsight } from "../services/memory-gate/hindsight-compose.mjs";
import { REGISTRY_LOGIN } from "./update/login.mjs";
import { compareVersions, isVersion } from "./update/release.mjs";
import { checkStartModels } from "./model-check.mjs";
import { parseTenantText } from "../tenant/tenant.mjs";
import { retiredProblems } from "../tenant/retired-fields.mjs";
import { retireTunnel } from "./retire-tunnel.mjs";
import { readJson, updatePaths, writeJson } from "./update/state.mjs";
import { HINDSIGHT_CONTAINER, readStamp, renderedEmbedding } from "./update/reembed.mjs";
import { embeddingIsLocal, markEmbeddingLocal, seedArgs, verifyEmbeddingModel } from "../services/memory-gate/embedding-model.mjs";
import { runPreflight } from "./preflight.mjs";
import { claimOutsideDatabase } from "./update/database-stamp.mjs";

/**
 * Where everything of a box lives, from the root and the tenant id. Two homes: `admin` is HOME of the installer and of the Settings service (the
 * tenant, every credential, the vault, the push key, what `render` writes: `secrets.env`, `image`), and `svcHome` is HOME of every other service
 * (run records, worktrees, repositories, caches: nothing a model must not read). A service is given the parts of the first that it needs through
 * mounts, never the directory (deploy/compose/compose.yml, "Two homes").
 */
export function layoutFor(root, id) {
  const home = join(root, "admin");
  const svcHome = join(root, "home");
  const configHome = join(home, ".config", "vera");
  return {
    root,
    home,
    svcHome,
    configHome,
    installEnv: join(configHome, "install.env"),
    tenantsRoot: join(configHome, "tenants"),
    tenantDir: join(configHome, "tenants", id),
    clientsDir: join(configHome, "credentials"),
    credentialDir: join(configHome, "credentials", id),
    vapidFile: join(configHome, "librechat-vapid.json"),
    state: join(home, ".local", "state", "vera", id),
    product: join(root, "product"),
  };
}

/** The parts of the product the compose project mounts from the host: the product skills, the compose file, and the supervisors and guards of the hosted Google accounts and of each person's Telegram. The head's browser guard is not one: the head's image carries it. */
export const PRODUCT_PARTS = ["deploy/compose", "sidecars/gws", "sidecars/telegram", "skills"];

/**
 * Puts the parts of the product the compose project mounts from the host (`PRODUCT_PARTS` of `from`, a checkout or the services image's code) in `to`, replacing what
 * was there. The directory itself is kept and only its contents replaced: a running container has it bind-mounted, and a mount of a directory that was deleted and made
 * again is an empty one. The update does this with the code of the release it puts in place (`update/run.mjs`).
 */
export function copyProductParts(from, to) {
  for (const part of PRODUCT_PARTS) {
    const source = join(from, part);
    const target = join(to, part);
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(target)) rmSync(join(target, entry), { recursive: true, force: true });
    cpSync(source, target, { recursive: true });
  }
}

/** `install.env` from what the box already has and what this run was given. Absolute paths and plain values only. */
export function installEnvText(existing, given) {
  const merged = { ...existing };
  for (const [key, value] of Object.entries(given)) if (value !== undefined && value !== "") merged[key] = value;
  const lines = ["# Written by `veractl install`; read by the CLI and by every service of the project. Absolute paths only: a service's env file expands no home shorthand."];
  for (const key of Object.keys(merged).sort()) lines.push(`${key}=${merged[key]}`);
  return `${lines.join("\n")}\n`;
}

/** The install.env keys an installer run takes from its own environment. */
/** The browser image of an installation that names none. */
const BROWSER_IMAGE = "vera-browser:158.0.8127.36-mcp1.10.1";

/** The third-party images compose starts for these features, as the product's compose file pins them: a host with no internet must have loaded them, since `up` has nowhere to pull from. */
function composeImages(imageRepo, features, env) {
  const { services } = parseYaml(readFileSync(join(imageRepo, "deploy/compose/compose.yml"), "utf8"), { merge: true });
  const names = ["mongodb", "head-switch", ...(features.memory ? ["hindsight"] : []), ...(features.meilisearch ? ["meilisearch"] : [])];
  return names.map((name) => services[name].image.replace(/\$\{(\w+):-([^}]*)\}/g, (_, key, fallback) => env[key] || fallback));
}

/** The name a `docker load`ed sandbox image goes by, with no release to name it by digest: `vera-sandbox` with the tag of the services image. */
export const sandboxTagFor = (services) => `vera-sandbox:${/^[^@]*:([\w.-]+)$/.exec(services ?? "")?.[1] ?? "latest"}`;

export const INSTALL_ENV_KEYS = ["VERA_SVC_HOME", "VERA_SERVICES_IMAGE", "VERA_PROXY_IMAGE", "VERA_REGISTRY", "VERA_HEAD_IMAGE", "VERA_LOADED_SANDBOX_IMAGE", "DOCKER_GID"];

export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/**
 * Records the first admin in the tenant file in one step, keeping every comment and key: `access.owner` (their email) and `access.ownerUserId`
 * (their head id) when the file does not carry them yet, and their id where the inbox placeholder is. Returns the new text, or `null` when there is
 * nothing to change.
 */
export function setAdmin(yamlText, { email, userId }) {
  const doc = parseDocument(yamlText);
  let changed = false;
  if (!doc.getIn(["access", "owner"])) { doc.setIn(["access", "owner"], email.trim().toLowerCase()); changed = true; }
  if (!doc.getIn(["access", "ownerUserId"])) { doc.setIn(["access", "ownerUserId"], userId); changed = true; }
  for (const sender of doc.getIn(["inbox", "senders"])?.items ?? []) {
    if (sender.get("userId") === PLACEHOLDER_USER_ID) { sender.set("userId", userId); changed = true; }
  }
  return changed ? doc.toString({ lineWidth: 0 }) : null;
}

/**
 * @typedef {Object} Io
 * @property {(line: string) => void} log
 * @property {(cmd: string, args: string[], opts?: { input?: string, env?: Record<string,string>, cwd?: string, inherit?: boolean }) => Promise<{ code: number, stdout: string, stderr: string }>} exec
 * @property {typeof fetch} fetch
 * @property {(ms: number) => Promise<void>} sleep
 */

/** The `docker` runner every Docker step goes through. */
const dockerOf = (io) => (args, input) => io.exec("docker", args, { input });

async function must(io, cmd, args, what, opts) {
  const result = await io.exec(cmd, args, opts);
  if (result.code !== 0) throw new Error(`install: ${what} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`);
  return result;
}

/**
 * @param {object} args
 * @param {{ answers: Record<string, any>, secrets: Record<string, string>, admin: { email: string, name?: string }, headImage?: string }} args.parsed
 * @param {{ root: string, dryRun?: boolean, skipUp?: boolean, env: NodeJS.ProcessEnv, imageRepo: string, nodeBin?: string, cli: string, runUp: (a: { repoRoot: string, tenant: string, compose: string }) => Promise<{ exitCode: number }>, runRender: (a: { repoRoot: string, tenant: string, target: string }) => Promise<unknown> }} args.opts
 * @param {Io} args.io
 */
export async function runInstall({ parsed, opts, io }) {
  const id = parsed.answers.id ?? "vera";
  const L = layoutFor(opts.root, id);
  const { log } = io;
  const result = { layout: L, tenantId: id, adminPassword: undefined, unset: [], created: [], preflight: [], url: undefined, caCert: undefined };

  if (opts.dryRun) {
    log(`[dry-run] would create ${L.home} and copy ${PRODUCT_PARTS.join(", ")} to ${L.product}`);
    log(`[dry-run] would write ${L.installEnv}, the tenant ${L.tenantDir} and the credentials under ${L.credentialDir}`);
    log("[dry-run] would build the head image, bring up the head, create the first admin, then bring up every service");
    return result;
  }

  // Local model files are checked before anything is written: a wrong or partial copy stops here.
  const modelDir = parsed.embeddingModel ? resolve(parsed.embeddingModel) : null;
  if (modelDir) await verifyEmbeddingModel(modelDir, opts.embeddingFiles);
  // Run again over an installation, an older version would put old images over data the newer release has migrated: refused before anything is written.
  // `install.sh` refuses it too, before it pulls; this is the guard when the script is an older copy than the one that would have.
  const running = readJson(updatePaths(L.state).release)?.version;
  const wanted = opts.env.VERA_RELEASE_VERSION || /(?:^|\/)vera-services:([^@/]+)$/.exec(opts.env.VERA_SERVICES_IMAGE ?? "")?.[1];
  if (isVersion(running) && isVersion(wanted) && compareVersions(wanted, running) < 0) {
    throw new Error(`install: this installation runs ${running} and this command names ${wanted}, which is older. Nothing was changed. Run it with ${running}, or go back with \`veractl rollback\` (\`install.sh rollback\`)`);
  }
  // A tenant that is already there says what it runs; otherwise the answers do (the same preset and `--no-memory` that `buildTenant` reads).
  const tenantFile = join(L.tenantDir, "tenant.yaml");
  const known = existsSync(tenantFile) ? parseYaml(readFileSync(tenantFile, "utf8")) : null;
  const gone = known ? retiredProblems(known) : [];
  if (gone.length) throw new Error(`install: ${tenantFile} names what this release no longer has. Nothing was changed. ${gone.join("; ")}`);
  const features = known?.features ?? { ...presetFeatures(parsed.answers.features ?? "standard"), ...(parsed.answers.memory === false ? { memory: false } : {}) };
  if (modelDir && !features.memory) throw new Error("install: --embedding-model is memory's model, and this installation has memory off");
  // An install from `docker load`ed images has nothing to fetch from: every image it lacks is named here, before anything is written.
  const preloaded = opts.env.VERA_IMAGES_PRELOADED === "1";
  // Images that were `docker load`ed may be on a host with no internet at all: asked once.
  const offline = preloaded && !(await io.fetch("https://example.com/", { method: "HEAD" }).then(() => true, () => false));
  const loadedSandbox = preloaded && !opts.env.VERA_SANDBOX_IMAGE_REF && features.workspace && !known?.sandbox?.image ? sandboxTagFor(opts.env.VERA_SERVICES_IMAGE) : null;
  if (preloaded) {
    const headRef = parsed.headImage ?? opts.env.VERA_HEAD_IMAGE;
    // Only these two can be done without, by installing without what runs them.
    const optional = [
      ...(features.browser && !opts.env.VERA_BROWSER_IMAGE_REF ? [known?.containerBrowser?.image ?? BROWSER_IMAGE] : []),
      ...(loadedSandbox ? [loadedSandbox] : []),
    ];
    const wanted = [
      ...(headRef && !existsSync(join(L.state, "image")) ? [headRef] : []),
      ...optional,
      // A host that reaches the internet lets compose pull these.
      ...(offline ? composeImages(opts.imageRepo, features, opts.env) : []),
    ];
    const missing = [];
    for (const image of wanted) if ((await io.exec("docker", ["image", "inspect", image])).code !== 0) missing.push(image);
    if (missing.length > 0) {
      const them = missing.length === 1 ? "it" : "them";
      const without = missing.every((image) => optional.includes(image)) ? `, or turn off what needs ${them} with --features standard` : "";
      throw new Error(`install: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not on this machine: docker load ${them} first (docs/self-host/install.md, "A host with no internet")${without}`);
    }
  }

  // Starting on Bedrock or on a compatible endpoint: what would be written is read by the loader and each of its models is called, before anything is written.
  const draft = known || (parsed.answers.provider?.kind ?? "anthropic") === "anthropic" ? null : buildTenant({ ...parsed.answers, adminEmail: parsed.admin.email, id });
  if (draft) {
    parseTenantText(stringifyYaml(draft), "the tenant these answers make");
    if (draft.models.providers[0].kind === "openai-compatible" && !parsed.secrets.modelKey) throw new Error("install: --provider openai-compatible needs the endpoint's key (--model-api-key-file or MODEL_API_KEY; any text if the server asks for none). Nothing was written");
    log("asking each model of the provider for an answer");
    await checkStartModels(draft, { key: parsed.secrets.modelKey, fetchImpl: io.modelFetch });
  }

  // 1. directories and the product copy ------------------------------------------------------------
  for (const dir of [L.home, L.svcHome, L.configHome, L.tenantsRoot, L.state, join(L.home, ".cache", "tmp"), join(L.svcHome, ".cache", "tmp")]) mkdirSync(dir, { recursive: true });
  mkdirSync(L.clientsDir, { recursive: true, mode: 0o700 });
  ensureSocketDirs(L.root);
  copyProductParts(opts.imageRepo, L.product);
  log(`directories ready under ${opts.root}; product files copied to ${L.product}`);

  // 2. install.env ---------------------------------------------------------------------------------
  const existingEnv = existsSync(L.installEnv) ? parseEnvFile(readFileSync(L.installEnv, "utf8")) : {};
  const given = { ...opts.env, ...(loadedSandbox ? { VERA_LOADED_SANDBOX_IMAGE: loadedSandbox } : {}) };
  writeFileSync(L.installEnv, installEnvText(existingEnv, Object.fromEntries(INSTALL_ENV_KEYS.map((k) => [k, given[k]]))));
  const installEnv = { ...existingEnv, ...Object.fromEntries(INSTALL_ENV_KEYS.filter((k) => given[k]).map((k) => [k, given[k]])) };
  log(`wrote ${L.installEnv}`);

  // 2b. the host -----------------------------------------------------------------------------------
  // What the features this install will run need of the machine, and whether the registry, the model endpoints and the embedding model's host answer. It only warns: the install goes on.
  result.preflight = await runPreflight({
    io,
    root: opts.root,
    env: opts.env,
    localEmbedding: modelDir !== null || embeddingIsLocal(L.state),
    features,
    registry: installEnv.VERA_REGISTRY ?? opts.env.VERA_REGISTRY,
    headImage: parsed.headImage ?? installEnv.VERA_HEAD_IMAGE,
    providers: draft ? draft.models.providers : Array.isArray(known?.models?.providers) ? known.models.providers : [{ kind: "anthropic", id: "anthropic", ...(parsed.answers.anthropicBaseUrl ? { baseURL: parsed.answers.anthropicBaseUrl.replace(/\/+$/, "") } : {}) }],
  });

  // 3. the tenant ----------------------------------------------------------------------------------
  let tenant;
  if (existsSync(tenantFile)) {
    log(`tenant ${id} exists at ${L.tenantDir}: kept as it is`);
    tenant = parseYaml(readFileSync(tenantFile, "utf8"));
  } else {
    // A host with no internet gets a tenant file that holds no check only the internet can answer.
    if (offline) log("this host reaches no internet: the web search server is given no healthcheck (add one in tenant.yaml if that changes)");
    tenant = buildTenant({ ...parsed.answers, adminEmail: parsed.admin.email, id, ...(offline ? { offline } : {}) });
    for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
      const path = join(L.tenantDir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    await gitInit(io, L.tenantsRoot, `install: tenant ${id}`);
    log(`wrote tenant ${id} to ${L.tenantDir}`);
  }

  // 4. credentials ---------------------------------------------------------------------------------
  const adminEmail = parsed.admin.email;
  const vapidPair = existsSync(L.vapidFile) ? JSON.parse(readFileSync(L.vapidFile, "utf8")) : vapidKeyPair(`mailto:${adminEmail}`);
  if (!existsSync(L.vapidFile)) writeSecretFile(L.vapidFile, JSON.stringify(vapidPair));
  // The Settings service's audit chain is keyed (`<config home>/audit/<tenant>.key`, 0600): made here, on the administrator's side, so the service finds it
  // and the key sits beside the vault's and the identity key, in the one directory only the installer and the Settings service mount.
  const auditKey = join(L.configHome, "audit", `${id}.key`);
  if (!existsSync(auditKey)) writeSecretFile(auditKey, generate("hex32"));
  const secrets = parsed.secrets;
  const creds = ensureCredentials({
    dir: L.credentialDir,
    plan: credentialPlan(tenant),
    given: { ANTHROPIC_API_KEY: secrets.anthropicKey, MODEL_API_KEY: secrets.modelKey, ANTHROPIC_ENDPOINT_URL: tenant.models.providers[0].baseURL, OIDC_CLIENT_ID: secrets.oidcClientId, OIDC_CLIENT_SECRET: secrets.oidcClientSecret },
    browser: { id, masterFile: BROWSER_MASTER_FILE },
    vapid: vapidPair.publicKey,
  });
  result.unset = creds.unset;
  result.created = creds.created;
  log(`credentials: ${creds.created.length} made, ${creds.kept.length} kept${creds.unset.length ? `; to provide in Settings: ${creds.unset.join(", ")}` : ""}`);

  // 5. the head's image ----------------------------------------------------------------------------
  const nodeBin = opts.nodeBin ?? "node";
  const headBase = parsed.headImage ?? installEnv.VERA_HEAD_IMAGE;
  const imageFile = join(L.state, "image");
  const baseFile = join(L.state, "image.base");
  const recordedBase = existsSync(baseFile) ? readFileSync(baseFile, "utf8").trim() : null;
  // The head is built again when there is no image yet, or when the base it was built on is not the one this run names (a new --head-image, or
  // a new VERA_HEAD_IMAGE in install.env): a second install with a new version must update the head, not keep the old one.
  const baseChanged = Boolean(headBase) && recordedBase !== headBase;
  if (!existsSync(imageFile) || baseChanged) {
    if (!headBase) throw new Error("install: no head image: pass --head-image <ref> or set VERA_HEAD_IMAGE (the base image the product's head is built from, docs/self-host/install.md)");
    // A reference under the registry is pulled every time (a tag may have moved); any other is used as it is when it is already here.
    const registryRef = Boolean(installEnv.VERA_REGISTRY) && headBase.startsWith(`${installEnv.VERA_REGISTRY}/`);
    if (registryRef || (await io.exec("docker", ["image", "inspect", headBase])).code !== 0) await must(io, "docker", ["pull", headBase], `pulling ${headBase}`, { inherit: true });
    await must(io, nodeBin, [join(opts.imageRepo, "deploy/overlay/build.mjs"), "--tenant", id, "--base", headBase, "--state-dir", L.state], "stamping the tenant's brand on the head image", {
      env: { VERA_OVERLAY_WORKDIR: join(L.state, "overlay") },
      inherit: true,
    });
    writeFileSync(baseFile, `${headBase}\n`);
  } else {
    log(`head image already built: ${readFileSync(imageFile, "utf8").trim()}`);
  }

  // 6. the browser image ---------------------------------------------------------------------------
  // By content, never by the tag's presence: a tag that already exists here may be an older build (an install updated in place kept the old front until the image was
  // rebuilt). From a registry the tag is pulled every time and points at what the registry holds now; from a checkout the image is built every time, which costs
  // seconds when nothing changed. `VERA_BROWSER_IMAGE_REF` (a digest reference, set by `install.sh` when it installs a release) is what the tag is pointed at, by digest.
  if (tenant.containerBrowser) {
    const image = tenant.containerBrowser.image ?? BROWSER_IMAGE;
    const registry = installEnv.VERA_REGISTRY;
    const pinned = opts.env.VERA_BROWSER_IMAGE_REF;
    const source = pinned || (registry ? `${registry}/${image}` : null);
    // `install.sh` with neither a registry nor a checkout (`VERA_IMAGES_PRELOADED`): an image that was `docker load`ed is used as it is, since building it needs the internet.
    const loaded = !source && opts.env.VERA_IMAGES_PRELOADED === "1" && (await io.exec("docker", ["image", "inspect", image])).code === 0;
    if (loaded) log(`browser image ${image} is on this machine`);
    const pulled = source ? await io.exec("docker", ["pull", source], { inherit: true }) : { code: 1 };
    if (pulled.code === 0) await must(io, "docker", ["tag", source, image], "tagging the browser image");
    else if (pinned) throw new Error(`install: pulling the release's browser image ${pinned} failed`);
    else if (!loaded) await must(io, "docker", ["build", "-t", image, join(opts.imageRepo, "deploy/browser-container")], "building the browser image", { inherit: true });
  }

  // 6b. the release this installation runs, and the login it reads the next one with ----------------
  // `install.sh --release <version>` names the release and its images by digest; an install from a checkout or from tags has no version, and says none. A record of the same version,
  // written by an earlier update, is the better witness and is kept; a run that puts another version in place rewrites it, so that the refusal of an older one compares with what runs. The registry login is the pull token the person gave the script: kept in the credentials, 0600, so that `veractl update`
  // and the Settings area can look for and pull the next release without it being given again.
  const recordFile = updatePaths(L.state).release;
  const record = readJson(recordFile);
  if (record ? isVersion(wanted) && wanted !== record.version : Boolean(opts.env.VERA_RELEASE_VERSION)) {
    writeJson(recordFile, {
      version: wanted,
      images: { head: headBase, services: installEnv.VERA_SERVICES_IMAGE, ...(opts.env.VERA_BROWSER_IMAGE_REF ? { browser: opts.env.VERA_BROWSER_IMAGE_REF } : {}), ...(opts.env.VERA_SANDBOX_IMAGE_REF ? { sandbox: opts.env.VERA_SANDBOX_IMAGE_REF } : {}), ...(opts.env.VERA_SANDBOX_CHROME_IMAGE_REF ? { "sandbox-chrome": opts.env.VERA_SANDBOX_CHROME_IMAGE_REF } : {}), ...(opts.env.VERA_DESKTOP_IMAGE_REF ? { desktop: opts.env.VERA_DESKTOP_IMAGE_REF } : {}), ...(opts.env.VERA_RUNNER_IMAGE_REF ? { runner: opts.env.VERA_RUNNER_IMAGE_REF } : {}), ...(opts.env.VERA_RUNNER_CHROME_IMAGE_REF ? { "runner-chrome": opts.env.VERA_RUNNER_CHROME_IMAGE_REF } : {}) },
      overlay: existsSync(imageFile) ? readFileSync(imageFile, "utf8").trim() : null,
      installedAt: new Date().toISOString(),
      // The model Hindsight's vectors will belong to, for the rollback check (`update-cli.mjs`): what an earlier render of this installation said, else this release's.
      embedding: readStamp(L.state) ?? record?.embedding ?? embeddingOf(existsSync(join(L.state, "hindsight.env")) ? readFileSync(join(L.state, "hindsight.env"), "utf8") : null) ?? renderedEmbedding(),
    });
    log(`release ${wanted} recorded`);
  }
  if (opts.env.VERA_REGISTRY_USER && opts.env.VERA_REGISTRY_TOKEN) writeSecretFile(join(L.credentialDir, REGISTRY_LOGIN), `user: ${opts.env.VERA_REGISTRY_USER}\ntoken: ${opts.env.VERA_REGISTRY_TOKEN}`);

  // 7. the head and its database -------------------------------------------------------------------
  const compose = join(L.product, "deploy/compose/compose.yml");
  const base = "http://127.0.0.1:3080";
  await opts.runRender({ repoRoot: L.product, tenant: id, target: "all" });
  const composeArgs = ["compose", "-f", compose, "--project-directory", L.state, "--env-file", join(L.state, "compose.env")];
  // `--skip-up` starts nothing: no container, no wait for the head, and so no first admin (a later run without the switch makes it).
  if (opts.skipUp) {
    log("--skip-up: everything is written and rendered; nothing was started");
    return result;
  }
  // `head-switch` is the door the head is reached at (127.0.0.1:3080); the head itself listens beside it (docs/operate/running.md, "Updating, rolling back and the version").
  await must(io, "docker", [...composeArgs, "up", "-d", "api", "mongodb", "head-switch"], "starting the head");
  await waitFor(io, async () => (await io.fetch(`${base}/health`)).ok, `the head at ${base}/health`, 120_000);

  // 8. the first admin -----------------------------------------------------------------------------
  if (tenant.auth.kind === "oidc") {
    // The owner has no password: they sign in through the provider, and `access.ownerUserId` (and the inbox's user) are recorded when they have, by `veractl auth bind-owner`,
    // which every `veractl up` also runs. What the head has to have now is the account its syncs sign in with, made before anyone: on an empty database it is the first account.
    const sync = await ensureSyncAccount({ tenant, credentialDir: L.credentialDir, container: "vera-librechat", docker: dockerOf(io) });
    log(sync.created ? `created the sync account ${sync.email}` : `the sync account ${sync.email} exists: its password is the stored one`);
    result.signIn = { kind: "oidc", owner: adminEmail };
  } else {
    const passwordGiven = secrets.adminPassword;
    const loginFile = join(L.credentialDir, "librechat-login");
    let password = passwordGiven;
    if (!password && existsSync(loginFile)) password = readFileSync(loginFile, "utf8").match(/^pass:\s*(.+)$/m)?.[1]?.trim();
    if (!password) { password = generatePassword(); result.adminPassword = password; }
    const recorded = parseYaml(readFileSync(tenantFile, "utf8"))?.access ?? {};
    const knownUserId = recorded.owner?.trim().toLowerCase() === adminEmail.trim().toLowerCase() && recorded.ownerUserId ? String(recorded.ownerUserId) : undefined;
    const admin = await ensureAdmin({ base, container: "vera-librechat", email: adminEmail, name: parsed.admin.name ?? adminEmail.split("@")[0], password, docker: dockerOf(io), fetchImpl: io.fetch, knownUserId });
    if (admin.unverified) log(`the admin ${adminEmail} already exists: left as it is (the password given is not theirs, so the stored login is kept)`);
    else {
      log(admin.created ? `created the first admin ${adminEmail}` : `the admin ${adminEmail} already exists and signs in`);
      writeSecretFile(loginFile, `email: ${adminEmail}\npass: ${password}`);
    }
    const text = readFileSync(tenantFile, "utf8");
    const withAdmin = setAdmin(text, { email: adminEmail, userId: admin.userId });
    if (withAdmin) {
      writeFileSync(tenantFile, withAdmin);
      await gitCommit(io, L.tenantsRoot, `install: the first admin is the owner and the inbox delivers to them`);
    }
  }

  // 9. memory, before the stack ------------------------------------------------------------------------
  // The agent sync that `up` ends with reads the tools of every server a voice mounts through the head, and the memory servers answer only once Hindsight does: its first
  // start migrates its database and warms the embedders, minutes. So Hindsight and the gate start first, and the installation's two archives are made now, with the policy
  // that redacts a credential before it is stored, so the first write of the first person already lands in a protected bank.
  const withMemory = parseYaml(readFileSync(tenantFile, "utf8"));
  if (runsHindsight(withMemory)) {
    if (modelDir) {
      await must(io, "docker", [...composeArgs, "create", "hindsight"], "making Hindsight's container and volume");
      const mounts = await must(io, "docker", ["inspect", "--format", "{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}}{{end}}{{end}}", HINDSIGHT_CONTAINER], "finding Hindsight's volume");
      await must(io, "docker", seedArgs({ volume: mounts.stdout.trim(), dir: opts.env.VERA_EMBEDDING_MODEL_HOST_DIR || modelDir }), "copying the embedding model into Hindsight's volume");
      // Marked only once the volume holds it: the render then keeps Hindsight off huggingface.co.
      markEmbeddingLocal(L.state);
      await opts.runRender({ repoRoot: L.product, tenant: id, target: "all" });
      log(`memory's embedding model taken from ${opts.env.VERA_EMBEDDING_MODEL_HOST_DIR || modelDir}`);
    }
    // An outside database is checked and marked before Hindsight first starts on it (`claimOutsideDatabase`).
    const unasked = await claimOutsideDatabase({ state: L.state, tenantId: id, composeArgs, project: "vera", exec: (args, options) => io.exec("docker", args, options), log });
    if (unasked) throw new Error(`install: ${unasked}. Hindsight was not started`);
    await must(io, "docker", [...composeArgs, "up", "-d", "hindsight", "memory-gate"], "starting Hindsight and the memory gate");
    const url = hindsightUrlFor({});
    log(`waiting for Hindsight at ${url}: its first start takes minutes`);
    const made = await ensureBanks({ url, key: readFileSync(join(L.credentialDir, withMemory.credentials.HINDSIGHT_API_KEY), "utf8").trim(), banks: installBanks(withMemory), fetchImpl: io.fetch, sleep: io.sleep });
    log(`memory banks ready, Memory Defense on: ${made.join(", ")}`);
  }

  // 10. every service ------------------------------------------------------------------------------
  // A container browser is started on first use and takes up to a minute (a devbox's Chrome profile, a second): the agent sync
  // below reads its tools through the head, so the services come up first and each browser is asked for, once, before it.
  await startVoiceBrowsers({ io, tenant, composeArgs, log });
  // Before `up`, whose `doctor` must ask through the installation's own door and not one an earlier release left open.
  await retireTunnel({ docker: (args) => io.exec("docker", args), stateDir: L.state, say: log });
  const up = await opts.runUp({ repoRoot: L.product, tenant: id, compose });
  if (up.exitCode !== 0) throw new Error(`install: the stack came up but \`doctor\` reports failures (exit ${up.exitCode}); see above`);

  const t = parseYaml(readFileSync(tenantFile, "utf8"));
  result.url = `https://${t.domain}`;
  const kind = t.deploy?.ingress?.kind ?? "acme";
  if (kind === "internal") result.caCert = "docker cp vera-proxy:/data/caddy/pki/authorities/local/root.crt ./vera-root.crt";
  return result;
}

/**
 * Brings the services up and asks the broker for each of the tenant's browser voices, so that the agent sync that follows finds their tools. A tenant with no container
 * browser does nothing here. `restore` runs it before its own `up` for the same reason the installer does: the sync is the first thing that reads a browser's tools.
 *
 * @param {{ io: Io, tenant: { id: string, containerBrowser?: { voices?: Record<string, unknown> } }, composeArgs: string[], log: (line: string) => void }} args
 */
export async function startVoiceBrowsers({ io, tenant, composeArgs, log }) {
  const voiceBrowsers = Object.keys(tenant.containerBrowser?.voices ?? {});
  if (!voiceBrowsers.length) return;
  await must(io, "docker", [...composeArgs, "up", "-d"], "starting the services");
  // The broker wants the head's service key before it starts anything; the installer is on the box that holds the key file.
  const keyFile = process.env.BROWSER_GATE_KEY_FILE ?? (tenant.id ? browserGateKeyFile(defaultStateDir(tenant.id)) : null);
  const key = keyFile ? readBrowserGateKey(keyFile) : null;
  for (const profile of voiceBrowsers) {
    await waitFor(io, async () => (await io.fetch("http://127.0.0.1:8322/ensure", { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-browser-gate-key": key } : {}) }, body: JSON.stringify({ profile }) })).ok, `the ${profile} browser`, 180_000);
    log(`browser ${profile} is up`);
  }
}

async function gitInit(io, dir, message) {
  if (!existsSync(join(dir, ".git"))) await must(io, "git", ["init", "-q", "-b", "main"], "git init", { cwd: dir });
  await gitCommit(io, dir, message);
}

async function gitCommit(io, dir, message) {
  const env = { GIT_AUTHOR_NAME: "Vera Install", GIT_AUTHOR_EMAIL: "install@vera.invalid", GIT_COMMITTER_NAME: "Vera Install", GIT_COMMITTER_EMAIL: "install@vera.invalid" };
  await must(io, "git", ["add", "-A", "."], "git add", { cwd: dir, env });
  const staged = await io.exec("git", ["diff", "--cached", "--quiet"], { cwd: dir, env });
  if (staged.code !== 0) await must(io, "git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", message], "git commit", { cwd: dir, env });
}

async function waitFor(io, probe, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await probe()) return;
    } catch {
      // not answering yet
    }
    if (Date.now() > deadline) throw new Error(`install: ${what} never answered within ${timeoutMs / 1000}s`);
    await io.sleep(1500);
  }
}

