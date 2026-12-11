// LOR-778: the one-time import of a devbox layout, `assistant backup --from-devbox`. A box that ran this product as units and loose Docker
// projects keeps its state in the places those used: the config home, a credentials directory, `~/.local/state/assistant/<id>`, the head's data
// directory, Hindsight's, OpenWA's and Telegram's named volumes, and one Chrome user-data directory per profile. This reads them, read-only,
// into an archive of the same shape as a backup of an installation, so that `assistant restore` onto a fresh compose install is the whole move.
//
// Nothing on the source is written. The database is dumped by the live database container when it runs, else from a COPY of its data directory
// opened by a throwaway container (a database that is stopped, or a copy someone made); a volume whose users are running is refused unless the
// caller says to stop them for the copy (a copy of a running database's files is not a copy of the database).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { clientsDir as clientsDirOf, configHome, tenantDirFor, tenantsRoot as tenantsRootOf } from "@assistant/core/install.mjs";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { composeVolumes, MONGO_CONTAINER, mongoAddress, readTenantFile } from "./context.mjs";
import { historyStep, mongoStep, sharedCredentialPaths, treeStep, volumeStep } from "./sources.mjs";

const PROFILE_NAME = /^[a-z][a-z0-9-]{1,31}$/;
/** What a Chrome profile directory holds that is a cache, a lock or a socket: not state, and most of its size. */
export const CHROME_EXCLUDES = ["./Singleton*", "./lockfile", "./DevToolsActivePort", "./BrowserMetrics*", "./Crashpad", "./GrShaderCache", "./ShaderCache", "./GraphiteDawnCache", "./component_crx_cache", "./Default/Cache", "./Default/Code Cache", "./Default/GPUCache", "./Default/DawnCache", "./Default/Service Worker/CacheStorage", "./Default/Service Worker/ScriptCache"];

const expand = (path, home) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** The volumes of the devbox's other projects, by the name of their project directory (`<project>_<volume>`). */
export const DEVBOX_VOLUMES = [
  { logical: "hindsight-data", volume: "hindsight_hindsight-data", role: "compose", key: "compose:hindsight-data" },
  { logical: "openwa-data", volume: "openwa_openwa-data", role: "extra", key: "extra:openwa-data" },
  { logical: "telegram-data", volume: "telegram_telegram-data", role: "extra", key: "extra:telegram-data" },
];

/**
 * @param {{ tenantId: string, repoRoot: string, env?: NodeJS.ProcessEnv, home?: string, options?: { mongoContainer?: string, volumes?: Record<string,string>, chromeDir?: string, profiles?: string[], helperImage?: string } }} input
 */
export function devboxContext({ tenantId, repoRoot, env = process.env, home = homedir(), options = {} }) {
  const config = configHome(env, home);
  const tenantDir = tenantDirFor(tenantId, env, home);
  const tenant = readTenantFile(tenantDir);
  const clientsDir = clientsDirOf(env, home);
  const stateDir = join(home, ".local", "state", "assistant", tenantId);
  const compose = composeVolumes(join(repoRoot, "deploy", "compose", "compose.yml"));
  return {
    kind: "devbox",
    tenantId,
    tenant,
    stateDir,
    configHome: config,
    tenantsRoot: tenantsRootOf(env, home),
    tenantDir,
    clientsDir,
    credentialRoot: credentialRootFor(tenant, clientsDir),
    dataDir: env.ASSISTANT_DATA ?? join(stateDir, "data"),
    pushDir: env.ASSISTANT_PUSH_STATE ?? join(stateDir, "push"),
    skillsDir: expand(tenant.skills?.dir ?? `~/.local/share/assistant/${tenantId}/skills`, home),
    svcSkillsDir: null,
    artifactsDir: typeof tenant.artifacts?.dir === "string" ? expand(tenant.artifacts.dir, home) : join(stateDir, "artifacts"),
    svcState: join(home, ".local", "state"),
    mongo: { container: options.mongoContainer ?? MONGO_CONTAINER, ...mongoAddress("") },
    mongoImage: compose.mongoImage,
    helperImage: options.helperImage ?? env.ASSISTANT_SERVICES_IMAGE ?? compose.mongoImage,
    volumes: DEVBOX_VOLUMES.map((v) => ({ ...v, volume: options.volumes?.[v.logical] ?? v.volume })),
    chromeDir: options.chromeDir ?? join(home, ".local", "share", "chrome-profiles"),
    ...profileSelection(options.profiles),
    home,
  };
}

/**
 * `--profile <dir>` carries a Chrome directory under its own name; `--profile <dir>=<name>` carries it as the browser profile `<name>` (a voice of the compose tenant is
 * its own browser profile: the devbox's `personal` is the chat voice's `chat`).
 */
export function profileSelection(given = []) {
  const profiles = [];
  const profileNames = {};
  const taken = new Map();
  for (const entry of given) {
    const [dir, name = dir, ...more] = entry.split("=");
    if (!dir || !name || more.length) throw new Error(`--profile ${entry}: write <directory> or <directory>=<profile name>`);
    if (!PROFILE_NAME.test(name)) throw new Error(`--profile ${entry}: "${name}" is not a name a browser profile of this product can have (lowercase letters, digits and dashes, 2 to 32 characters)`);
    if (taken.has(name)) throw new Error(`--profile: "${taken.get(name)}" and "${dir}" would both be the browser profile "${name}"`);
    taken.set(name, dir);
    profiles.push(dir);
    profileNames[dir] = name;
  }
  return { profiles: profiles.length ? profiles : undefined, profileNames };
}

/** The state files of the services of a devbox, as paths under `~/.local/state`, which an installation keeps under its services' home. */
export function devboxServiceState(ctx) {
  const id = ctx.tenantId;
  const own = join(ctx.svcState, "assistant", id);
  const routines = existsSync(own) ? readdirSync(own).filter((n) => /^routine-notify.*\.json$/.test(n)).map((n) => `assistant/${id}/${n}`) : [];
  return [`assistant/${id}/watch`, `assistant/${id}/pages`, `assistant/${id}/skills`, ...routines, "agent-escalation", "assistant-budget", "agent-receipts"];
}

const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ACCOUNT_ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

/**
 * The Google sign-ins of the devbox's Workspace servers that the tenant's hosted accounts need (`hosted.kind: google-workspace`): for each such server of the tenant file, the account's
 * address (`hosted.email`) names the file `<state>/agents-mcp/<client>/<a directory named google...>/credentials/<address>.json` the devbox's server wrote when the person signed in, and the install's container
 * of that server (`gws-accounts`) reads `data/gws-accounts/<server>/credentials/<address>.json`. A server with no address, or whose address has no sign-in on this devbox, carries nothing and says so;
 * an address signed in under two clients is ambiguous and is refused, since which sign-in to carry is the person's to say.
 *
 * @returns {{ server: string, email: string, file: string }[]}
 */
export function gwsSignIns(ctx, log = () => {}) {
  const root = join(ctx.svcState, "agents-mcp");
  const out = [];
  for (const server of ctx.tenant.servers ?? []) {
    const hosted = server?.hosted;
    if (hosted?.kind !== "google-workspace") continue;
    if (!SERVER_NAME.test(String(server.name))) throw new Error(`backup: the hosted Google server "${server.name}" has a name that cannot be a directory of the install's data`);
    const email = hosted.email;
    if (!email) {
      log(`the hosted Google server ${server.name} names no account address (hosted.email): its sign-in is not carried, sign in again from the head`);
      continue;
    }
    if (!ACCOUNT_ADDRESS.test(email)) throw new Error(`backup: the hosted Google server "${server.name}" names an account address that cannot be a file name`);
    const found = [];
    for (const client of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
      if (!client.isDirectory()) continue;
      for (const sub of readdirSync(join(root, client.name), { withFileTypes: true })) {
        if (!sub.isDirectory() || !/^google/.test(sub.name)) continue;
        const file = join(root, client.name, sub.name, "credentials", `${email}.json`);
        if (existsSync(file)) found.push(file);
      }
    }
    if (found.length > 1) throw new Error(`backup: the Google account ${email} (server ${server.name}) is signed in under more than one client of this devbox (${found.join(", ")}): remove the one that is not the one to carry`);
    if (!found.length) {
      log(`no Google sign-in of ${email} on this devbox for the server ${server.name}: it is not carried, sign in again from the head`);
      continue;
    }
    out.push({ server: server.name, email, file: found[0] });
  }
  return out;
}

/**
 * The sign-ins above as one tree entry for `data/gws-accounts`. A directory of links (nothing is copied, and nothing on the devbox is written) is what `tar` follows, so each
 * file is read from where it is and named where the install keeps it.
 */
export async function gwsAccountsStep(ctx, { docker, log = () => {} }) {
  const accounts = gwsSignIns(ctx, log);
  if (!accounts.length) return null;
  const paths = accounts.map(({ server, email }) => `${server}/credentials/${email}.json`);
  return {
    meta: { kind: "tree", key: "gws-accounts", paths, whole: false },
    open: async function* open() {
      const stage = mkdtempSync(join(tmpdir(), "asbk-gws-"));
      try {
        for (const [i, { file }] of accounts.entries()) {
          mkdirSync(join(stage, paths[i], ".."), { recursive: true });
          symlinkSync(file, join(stage, paths[i]));
        }
        yield* docker.source(["-C", stage, "-h", "--numeric-owner", "-cf", "-", "--", ...paths], "reading the Google sign-ins", { cmd: "tar" });
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
  };
}

/** The Chrome user-data directories to carry: every directory of the profiles directory but its own backups, or the ones named. */
export function chromeProfiles(ctx, log = () => {}) {
  if (!existsSync(ctx.chromeDir)) return [];
  const names = readdirSync(ctx.chromeDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "backups").map((e) => e.name).sort();
  const wanted = ctx.profiles?.length ? ctx.profiles : names;
  const out = [];
  for (const name of wanted) {
    if (!names.includes(name)) throw new Error(`there is no Chrome profile "${name}" under ${ctx.chromeDir} (it has: ${names.join(", ") || "none"})`);
    if (!PROFILE_NAME.test(name) && !ctx.profileNames?.[name]) {
      log(`the Chrome profile "${name}" has a name a browser profile of this product cannot have (lowercase letters, digits and dashes, 2 to 32 characters): it is not carried`);
      continue;
    }
    out.push(name);
  }
  return out;
}

/** Whether a Chrome process is using the profile now: its `SingletonLock` is a link to `<host>-<pid>`. */
export function profileInUse(dir) {
  try {
    const pid = Number(readlinkSync(join(dir, "SingletonLock")).split("-").pop());
    if (!Number.isInteger(pid) || pid < 1) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** The database of a devbox: dumped by its running container, else from a copy of its data directory opened by a throwaway one. */
export async function devboxMongoStep(ctx, { docker }) {
  if (await docker.isRunning(ctx.mongo.container)) return mongoStep(ctx.mongo, { docker });
  const source = join(ctx.dataDir, "mongo");
  if (!existsSync(source)) return null;
  if (!ctx.mongoImage) throw new Error("backup: the compose file names no database image to open a copy of the data directory with");
  return {
    meta: { kind: "mongo", key: "head", db: ctx.mongo.db, encoding: "mongodump-archive-gzip" },
    open: () => dumpFromCopy({ source, image: ctx.mongoImage, db: ctx.mongo.db, docker }),
  };
}

async function* dumpFromCopy({ source, image, db, docker }) {
  const scratch = mkdtempSync(join(tmpdir(), "asbk-mongo-"));
  const name = `asbk-mongo-${process.pid}-${Date.now().toString(36)}`;
  try {
    const copy = join(scratch, "db");
    mkdirSync(copy, { mode: 0o700 });
    cpSync(source, copy, { recursive: true, preserveTimestamps: true });
    const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    await docker.must(["run", "-d", "--name", name, "--network", "none", "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "-v", `${copy}:/data/db`, image, "mongod", "--noauth", "--bind_ip", "127.0.0.1", "--wiredTigerCacheSizeGB", "0.25"], "opening a copy of the database");
    const deadline = Date.now() + 120_000;
    for (;;) {
      const r = await docker.run(["exec", name, "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]);
      if (r.code === 0 && r.stdout.trim().endsWith("1")) break;
      if (Date.now() > deadline) throw new Error("the copy of the database did not open within 120 seconds");
      await new Promise((r2) => setTimeout(r2, 1500));
    }
    yield* docker.source(["exec", name, "mongodump", "--quiet", "--archive", "--gzip", "--host", "127.0.0.1", "--db", db], "dumping the copy of the database");
  } finally {
    await docker.run(["rm", "--force", name]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * @returns {Promise<{ quiesce: string[], steps: object[] }[]>}
 */
export async function devboxPlan(ctx, { docker, log = () => {} }) {
  const image = ctx.helperImage;
  const deps = { docker, image };
  const groups = [];
  const steps = [];
  const add = (step) => { if (step) steps.push(step); };

  add(await historyStep({ tenantsRoot: ctx.tenantsRoot, id: ctx.tenantId }, deps));
  add(await treeStep({ key: "tenant", base: ctx.tenantsRoot, paths: [ctx.tenantId], excludes: [".git"] }, deps));
  add(await treeStep({ key: "config", base: ctx.configHome, paths: ["vault.key", "vault-keys", `identity/${ctx.tenantId}.key`, `audit/${ctx.tenantId}.key`, "librechat-vapid.json", "librechat-inbox.token"] }, deps));
  add(await treeStep({ key: "credentials", base: ctx.credentialRoot, whole: true }, deps));
  add(await treeStep({ key: "credentials-shared", base: ctx.clientsDir, paths: sharedCredentialPaths(ctx) }, deps));
  add(await treeStep({ key: "skills", base: ctx.skillsDir, whole: true }, deps));
  add(await treeStep({ key: "artifacts", base: ctx.artifactsDir, whole: true }, deps));
  add(await treeStep({ key: "push", base: ctx.pushDir, whole: true }, deps));
  add(await treeStep({ key: "state", base: ctx.stateDir, paths: ["agents.json", "browser-gate.key", "settings"] }, deps));
  add(await treeStep({ key: "svc-state", base: ctx.svcState, paths: devboxServiceState(ctx) }, deps));
  add(await treeStep({ key: "data", base: ctx.dataDir, paths: ["images", "uploads", "subscription-proxy"] }, deps));
  add(await gwsAccountsStep(ctx, { docker, log }));
  add(await devboxMongoStep(ctx, deps));
  groups.push({ quiesce: [], steps: steps.splice(0) });

  for (const v of ctx.volumes) {
    const step = await volumeStep({ key: v.key, volume: v.volume, logical: v.logical, role: v.role, image }, deps);
    if (!step) {
      log(`the volume ${v.volume} does not exist here: not carried`);
      continue;
    }
    groups.push({ quiesce: await docker.containersUsing(v.volume), steps: [step] });
  }

  for (const dirName of chromeProfiles(ctx, log)) {
    const name = ctx.profileNames?.[dirName] ?? dirName;
    const dir = join(ctx.chromeDir, dirName);
    if (profileInUse(dir)) log(`the Chrome profile ${name} is open right now: its cookies are copied as they are on disk (close it with \`chrome-profiles down ${name}\` for a copy that is whole)`);
    const step = await treeStep({ key: `chrome:${name}`, base: dir, paths: ["."], excludes: CHROME_EXCLUDES, whole: true }, deps);
    if (!step) continue;
    step.meta = { kind: "profile", key: `chrome:${name}`, profile: name, purpose: `Imported from the devbox profile ${name}`, excludes: CHROME_EXCLUDES };
    groups.push({ quiesce: [], steps: [step] });
  }
  return groups.filter((g) => g.steps.length);
}
