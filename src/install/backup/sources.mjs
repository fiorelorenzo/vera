// What a backup of a compose installation holds, as an ordered plan of steps. Nothing is stopped for any of them: the head, Hindsight, OpenWA, Telegram and every browser profile
// keep running, and each part is read in the way that is as consistent as that allows:
//   - the head's database and Hindsight's are dumped by their own server (`mongodump`, `pg_dump`), each a snapshot taken by the database itself;
//   - the credentials, the tenant and the services' state are written whole by their writers (a temporary file and a rename, an exclusive create);
//   - the files of the head, the workspace, the artifacts and the volumes of OpenWA, Telegram, the proxy and the browser profiles are copied as they are while their service runs: a file
//     that is being written as it is read can be torn (`docs/operate/running.md`, "Backup and restore", says which and what that costs).
//
// A step is `{ meta, open }`: `meta` is what the manifest lists, `open()` starts producing the entry's bytes (a child process, so nothing is read
// until it is the entry's turn). Steps are built here from what is on the machine now, and only for what exists: a feature that is off has no
// volume and no directory, and contributes no entry.
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { embeddingOf } from "../../services/memory-gate/hindsight-compose.mjs";
import { DATABASE_ENV, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { dumpStreamArgs } from "./outside-db.mjs";
import { checkRecordedDatabase, halfRestoredDump, halfRestoredWhy, memoryUnsettled, outsideMemory, readDatabaseClaim, readDatabaseMoved, unsettledWhy } from "../update/database-stamp.mjs";
import { memoryBusy, removeMoveDump } from "../update/state.mjs";
import { readStamp } from "../update/reembed.mjs";
import { BROWSER_OWNER_LABEL, BROWSER_TENANT_LABEL, HINDSIGHT_CONTAINER } from "./context.mjs";
import { dumpArgs } from "./hindsight-db.mjs";
import { BACKUP_LEFT_OUT } from "../coding-data.mjs";

const readable = (path) => {
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const isDir = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The head's files a backup carries, under its data directory. */
export const DATA_PATHS = ["images", "uploads", "gws", "gws-accounts", "subscription-proxy"];

/**
 * Every part a backup may hold, by the key of its step; a compose volume's is `compose:<name>` (`COMPOSE_VOLUMES`), a browser profile's `browser:<volume>`.
 * A part that is not listed stops the plan: each one holds something of a person or says it does not, in the erasure registry (`../../erasure/registry.mjs`),
 * whose test reads this list.
 */
export const BACKUP_KEYS = ["tenant", "config", "credentials", "credentials-shared", "skills", "artifacts", "workspace", "push", "state", "svc-state", "data", "head", "hindsight"];

/** The compose volumes a backup carries. Sockets and caches are not state. Hindsight's volume is read as a database dump while it runs (`hindsightStep`), as its files only when it does not. */
export const COMPOSE_VOLUMES = [
  { name: "librechat-data" },
  { name: "hindsight-data" },
  // The messaging sessions: each linked WhatsApp account and each signed-in Telegram account, and the key a person's OpenWA key is checked against. Carried only when the tenant hosts the service.
  { name: "openwa-data", hosted: "openwa" },
  { name: "telegram-data", hosted: "telegram" },
  { name: "proxy-data" },
  { name: "proxy-config" },
];

/** Whether the tenant runs the hosted service a volume belongs to (a volume with no `hosted` is carried always). */
const hostsService = (tenant, spec) => !spec.hosted || (tenant?.servers ?? []).some((s) => s?.hosted?.kind === spec.hosted);

/**
 * What a tar that exits 1 says: a file changed while it was read. It is not a failure (the files of a running service are copied as they are), but the copy of that tree or volume is not
 * a snapshot, so whoever runs the backup is told which one (`report`, the writer's warning).
 */
const changedWhileRead = (what, report) => (code) => {
  if (code === 1) report?.(`files of ${what} changed while they were read, so its copy is not a snapshot: a file written at that moment can be torn`);
};

/** A tar of `paths` under `base`, read here when this process can, else through a throwaway container that mounts `base` read-only. */
export function treeSource({ base, paths, excludes = [] }, { docker, image, what, report }) {
  const onExit = changedWhileRead(what, report);
  if (readable(base)) {
    return docker.source(["-C", base, "--numeric-owner", ...excludes.map((e) => `--exclude=${e}`), "-cf", "-", "--", ...paths], `reading ${what}`, { cmd: "tar", okCodes: [0, 1], onExit });
  }
  if (!image) throw new Error(`backup: ${base} cannot be read from here, and this service may not start a container that reads it`);
  return docker.tarPathsOut(base, image, { paths, excludes, what, onExit });
}

/**
 * One tree entry, or null when none of its paths exist. `whole` takes the directory's content. A directory this process cannot see (a service's own
 * filesystem holds only the mounts it was given, and the engine knows the machine's real paths) is asked about through a throwaway container that mounts it.
 *
 * `visible` is for a service that is not allowed that container (Settings, whose Docker guard starts none that mounts a host path): the directories it has mounted.
 * A tree under one of them is read here or is not there; a tree outside them is an error, never a quietly smaller copy.
 */
export async function treeStep({ key, base, paths, whole = false, excludes = [], note }, { docker, image, visible }) {
  if (!base) return null;
  if (visible && !visible.some((root) => base === root || base.startsWith(`${root}/`))) {
    throw new Error(`backup: ${key} is in ${base}, which is outside the directories this service reads (${visible.join(", ")}): copy it with \`veractl backup\` on the machine`);
  }
  const through = visible ? undefined : image;
  let present;
  if (isDir(base)) present = whole ? ["."] : paths.filter((p) => existsSync(join(base, p)));
  else if (through && (await docker.pathsPresent(base, through, ["."])).length) present = whole ? ["."] : await docker.pathsPresent(base, through, paths);
  else return null;
  if (!present.length) return null;
  const meta = { kind: "tree", key, paths: whole ? [] : present, whole };
  if (excludes.length) meta.excludes = excludes;
  if (note) meta.note = note;
  return { meta, open: (report) => treeSource({ base, paths: present, excludes }, { docker, image: through, what: `${key} (${base})`, report }) };
}

/** The tenant's git history as a `git fast-export` stream restricted to the tenant's own directory, or null when there is none to carry. */
export async function historyStep({ tenantsRoot, id }, { docker }) {
  if (!existsSync(join(tenantsRoot, ".git"))) return null;
  const git = (args) => docker.run(["-C", tenantsRoot, "-c", "safe.directory=*", ...args], { cmd: "git" });
  const last = await git(["log", "-1", "--format=%H", "--", id]);
  if (last.code !== 0 || !last.stdout.trim()) return null;
  const branch = (await git(["symbolic-ref", "--short", "HEAD"])).stdout.trim() || "main";
  return {
    meta: { kind: "history", key: "tenant", branch, head: last.stdout.trim() },
    open: () => docker.source(["-C", tenantsRoot, "-c", "safe.directory=*", "fast-export", "--all", "--signed-tags=strip", "--tag-of-filtered-object=drop", "--", id], "reading the tenant's history", { cmd: "git" }),
  };
}

/** The head's database as a `mongodump` archive, dumped inside the database's own container, with the password handed over by name. */
export function mongoStep({ container, user, password, db }, { docker }) {
  const script = 'exec mongodump --quiet --archive --gzip --host 127.0.0.1 --port 27017 --db "$MDB" ${MUSER:+--username "$MUSER" --password "$MPASS" --authenticationDatabase admin}';
  return {
    meta: { kind: "mongo", key: "head", db, encoding: "mongodump-archive-gzip" },
    open: () => docker.source(["exec", "-i", "-e", "MDB", "-e", "MUSER", "-e", "MPASS", container, "sh", "-c", script], "dumping the head's database", { env: { MDB: db, MUSER: user ?? "", MPASS: password ?? "" } }),
  };
}

/**
 * Hindsight's memory as a `pg_dump` of its Postgres, taken inside its container while it answers: a consistent snapshot of every schema, with no stop. It is what `embedding` (the model that
 * made the vectors) belongs to, as for the volume it replaces. Hindsight's own volume also holds the embedding model's download, which a restored Hindsight fetches again.
 */
export function postgresStep({ container = HINDSIGHT_CONTAINER, embedding, hindsightImage }, { docker }) {
  // `hindsightImage` is the Hindsight that made the schema: a dump loads only into a database made by the same one (`restore.mjs`).
  const meta = { kind: "postgres", key: "hindsight", encoding: "pg_dump-custom", hindsightImage };
  if (embedding) meta.embedding = embedding;
  return { meta, open: () => docker.source(dumpArgs(container), "dumping Hindsight's database") };
}

/**
 * The memory on an outside database (`memory.database.url`): a `pg_dump` of it from a client container, whether Hindsight runs or not. `database` says where it was and `claim` how it
 * is marked, which a restore writes down before its render. The volume holds only the model's cache and is not copied.
 */
export function outsideDatabaseStep({ url, embedding, hindsightImage, claim }, { docker }) {
  const meta = { kind: "postgres", key: "hindsight", encoding: "pg_dump-custom", hindsightImage, database: locationOf(parseDatabaseUrl(url, DATABASE_ENV)) };
  if (claim) meta.claim = claim;
  if (embedding) meta.embedding = embedding;
  return { meta, open: () => docker.source(dumpStreamArgs(), "dumping Hindsight's database", { env: databaseEnv(url) }) };
}

/**
 * Hindsight's memory: dumped by its own database while it runs; its volume's files when its container has stopped or was never started (`exited`, `created`, or no container: a stopped
 * database is a consistent set of files, and a dump needs a server to ask). Any other state (restarting, paused, being removed) is neither, and is an error to try again from. Null when the
 * installation has no Hindsight volume.
 *
 * The state is read when the plan is made and again when the files are about to be read: a Hindsight that started in between would be read mid-write, so the copy stops.
 */
export async function hindsightStep({ volume, logical, embedding, image }, { docker }) {
  if ((await docker.volumeLabels(volume)) === null) return null;
  const state = await docker.stateOf(HINDSIGHT_CONTAINER);
  if (state?.status === "running") return postgresStep({ embedding, hindsightImage: state.image }, { docker });
  if (state && !["exited", "created"].includes(state.status)) throw new Error(`backup: Hindsight is ${state.status}, so neither its database can be dumped nor its files copied: try again when it is running or stopped`);
  const files = await volumeStep({ key: `compose:${logical}`, volume, logical, role: "compose", image, embedding }, { docker });
  if (!files) return null;
  const open = files.open;
  files.open = async function* guarded(report) {
    const now = await docker.stateOf(HINDSIGHT_CONTAINER);
    if (now && now.status !== "exited" && now.status !== "created") throw new Error(`backup: Hindsight started (${now.status}) after the backup was planned, and a database that runs is not copied as files: run the backup again`);
    yield* open(report);
  };
  return files;
}

/** A docker volume's files, with the labels it carries (a made browser profile is nothing but these). */
export async function volumeStep({ key, volume, logical, role, image, embedding }, { docker }) {
  const labels = await docker.volumeLabels(volume);
  if (labels === null) return null;
  const meta = { kind: "volume", key, volume, role, labels };
  if (logical) meta.logical = logical;
  // Hindsight's vectors belong to the model that made them: a restore onto a release that configures another is refused (`restore.mjs`).
  if (embedding) meta.embedding = embedding;
  return { meta, open: (report) => docker.tarVolumeOut(volume, image, { onExit: changedWhileRead(`the volume ${volume}`, report) }) };
}

/** The names of the browser profile volumes (and their workspaces) the tenant owns. */
export async function browserVolumes({ tenantId }, { docker }) {
  return (await docker.listVolumes({ [BROWSER_OWNER_LABEL]: "true", [BROWSER_TENANT_LABEL]: tenantId })).sort();
}

/** The steps of the stateful parts of the admin side of a compose installation, in the order a restore wants them. Nothing in them stops a service. */
export async function installPlan(ctx, { docker, visible }) {
  const image = ctx.helperImage;
  const deps = { docker, image, visible };
  const steps = [];
  const add = (step) => { if (step) steps.push(step); };

  // Only a memory that stands as served is copied: not one half put back, half moved or half restored.
  removeMoveDump(ctx.stateDir);
  if (memoryBusy(ctx.stateDir)) throw new Error("backup: a move or a restore of the memory is running: try again when it has finished");
  const half = halfRestoredDump(ctx.stateDir);
  if (half) throw new Error(`backup: ${halfRestoredWhy(half)}`);
  const unsettled = memoryUnsettled(ctx.stateDir);
  if (unsettled) throw new Error(`backup: ${unsettledWhy(unsettled)}`);
  if (readDatabaseMoved(ctx.stateDir)) throw new Error("backup: the memory's database was given another address and its mark has not been found there yet: run `veractl up` first");

  add(await historyStep({ tenantsRoot: ctx.tenantsRoot, id: ctx.tenantId }, deps));
  add(await treeStep({ key: "tenant", base: ctx.tenantsRoot, paths: [ctx.tenantId], excludes: [".git"] }, deps));
  add(await treeStep({ key: "credentials", base: ctx.credentialRoot, whole: true }, deps));
  add(await treeStep({ key: "credentials-shared", base: ctx.clientsDir, paths: sharedCredentialPaths(ctx) }, deps));
  // The keys after the credential files they seal: a person's key is made at their first value, so one saved while those are read would otherwise be sealed with a key
  // the copy lacks. They stay ahead of everything else, since a restore renders with them before it reaches the database.
  add(await treeStep({ key: "config", base: ctx.configHome, paths: ["vault.key", "vault-keys", `identity/${ctx.tenantId}.key`, `audit/${ctx.tenantId}.key`, "librechat-vapid.json", "librechat-inbox.token"] }, deps));
  add(await treeStep({ key: "skills", base: ctx.skillsDir, whole: true }, deps));
  if (ctx.svcSkillsDir && ctx.svcSkillsDir !== ctx.skillsDir && steps.every((st) => st.meta.key !== "skills")) add(await treeStep({ key: "skills", base: ctx.svcSkillsDir, whole: true }, deps));
  add(await treeStep({ key: "artifacts", base: ctx.artifactsDir, whole: true }, deps));
  // Every person's workspace files. The service writes them live, like the artifacts, so they are read without stopping anything.
  add(await treeStep({ key: "workspace", base: ctx.workspaceDir, whole: true, excludes: [...BACKUP_LEFT_OUT.workspace] }, deps));
  add(await treeStep({ key: "push", base: ctx.pushDir, whole: true }, deps));
  add(await treeStep({ key: "state", base: ctx.stateDir, paths: adminStatePaths(ctx.stateDir), excludes: [...BACKUP_LEFT_OUT.state] }, deps));
  // The run records of the coding work earlier releases did are not carried (`veractl coding-data` exports and removes them).
  add(await treeStep({ key: "svc-state", base: ctx.svcState, whole: true, excludes: [...BACKUP_LEFT_OUT["svc-state"]] }, deps));

  // The head's files and its database, read while the head runs: the database is dumped by its own server, the files are copied as they are.
  add(await treeStep({ key: "data", base: ctx.dataDir, paths: DATA_PATHS, excludes: [...BACKUP_LEFT_OUT.data] }, deps));
  add(mongoStep({ ...ctx.mongo }, deps));
  const own = new Map(COMPOSE_VOLUMES.map((v) => [v.name, v]));
  for (const logical of ctx.composeVolumes) {
    const spec = own.get(logical);
    if (!spec || !hostsService(ctx.tenant, spec)) continue;
    const volume = `${ctx.project}_${logical}`;
    if (logical === "hindsight-data") {
      const envText = existsSync(join(ctx.stateDir, "hindsight.env")) ? readFileSync(join(ctx.stateDir, "hindsight.env"), "utf8") : null;
      const embedding = readStamp(ctx.stateDir) ?? embeddingOf(envText);
      const url = databaseUrlOf(envText);
      // A copy without the memory would look whole: an outside one that the rendered file does not name is not copied around.
      const outside = url ? null : outsideMemory(ctx.stateDir);
      if (outside) throw new Error(`backup: the memory of this installation is in the database ${outside} and ${join(ctx.stateDir, "hindsight.env")} does not name it: run \`veractl up\` first`);
      // The Hindsight that made the schema is the one that runs, else the release's.
      if (url) {
        // The mark is asked of the database that is about to be dumped: another's, a retired one or a half-loaded one is not this installation's memory.
        await checkRecordedDatabase({ state: ctx.stateDir, url, tenant: ctx.tenantId, project: ctx.project, readOnly: true,
          // A claimed installation's database carries its mark: one without (made anew at the same address) is not its memory.
          requireMark: readDatabaseClaim(ctx.stateDir) !== null, exec: (args, options) => docker.run(args, options) }).catch((err) => {
          throw new Error(`backup: ${err.message}`);
        });
      }
      if (url) add(outsideDatabaseStep({ url, embedding, claim: readDatabaseClaim(ctx.stateDir), hindsightImage: (await docker.stateOf(HINDSIGHT_CONTAINER))?.image ?? ctx.hindsightImage }, deps));
      else add(await hindsightStep({ volume, logical, embedding, image }, deps));
    } else {
      add(await volumeStep({ key: `compose:${logical}`, volume, logical, role: "compose", image }, deps));
    }
  }

  // A browser profile's volume, copied as it is: a running profile stays running and a stopped one stays stopped (the broker wakes it on the next call and puts it to sleep by its own idle clock).
  for (const volume of await browserVolumes({ tenantId: ctx.tenantId }, deps)) add(await volumeStep({ key: `browser:${volume}`, volume, role: "browser", image }, deps));
  const undeclared = steps.find(({ meta }) => !BACKUP_KEYS.includes(meta.key) && !/^(compose|browser):/.test(meta.key));
  if (undeclared) throw new Error(`backup: ${undeclared.meta.key} is not a declared part (BACKUP_KEYS)`);
  return steps;
}

/** The files of the admin's state directory a restore needs: what `render` does not write again. */
export function adminStatePaths(stateDir) {
  const wanted = ["agents.json", "helper-agents.json", "browser-gate.key", "broker.key", "sandbox-egress.key", "sandbox-jobs.key", "settings", "pages", "watch", "skills",
    // The domain passkeys were made on (`passkey-domain.mjs`): without it a restore onto another domain passes the render's refusal.
    "passkeys-domain",
    // Teams were on (`update/teams.mjs`): what they own is in the database a restore brings back, whatever the tenant file says now.
    "teams-were-on"];
  const found = existsSync(stateDir) ? readdirSync(stateDir).filter((n) => /^routine-notify.*\.json$/.test(n)) : [];
  return [...wanted, ...found];
}

/** The credential files a tenant names by a path under the shared credentials directory (`{ path }`), which live outside its own directory. */
export function sharedCredentialPaths(ctx) {
  const out = [];
  for (const value of Object.values(ctx.tenant.credentials ?? {})) {
    const rel = value && typeof value === "object" ? value.path : null;
    if (typeof rel === "string" && !rel.startsWith("/") && !rel.split("/").includes("..") && !rel.startsWith(`${ctx.tenantId}/`) && existsSync(join(ctx.clientsDir, rel))) out.push(rel);
  }
  return [...new Set(out)].sort();
}
