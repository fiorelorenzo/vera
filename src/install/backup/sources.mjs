// What a backup of a compose installation holds, as an ordered plan of groups. A group is the entries that can be read while the same
// writers are stopped (`quiesce`): the head while its database and files are read, Hindsight, OpenWA or Telegram while its volume is, a browser while its profile is.
// Everything else (the credentials, the tenant, the services' state) is written whole by its writers (a temporary file and a rename, an
// exclusive create), so it is read with the services running.
//
// A step is `{ meta, open }`: `meta` is what the manifest lists, `open()` starts producing the entry's bytes (a child process, so nothing is read
// until it is the entry's turn). Steps are built here from what is on the machine now, and only for what exists: a feature that is off has no
// volume and no directory, and contributes no entry.
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { embeddingOf } from "../../services/memory-gate/hindsight-compose.mjs";
import { readStamp } from "../update/reembed.mjs";
import { BROWSER_OWNER_LABEL, BROWSER_PROFILE_LABEL, BROWSER_TENANT_LABEL, HEAD_CONTAINER, HINDSIGHT_CONTAINER, OPENWA_CONTAINER, TELEGRAM_CONTAINER } from "./context.mjs";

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

/** The compose volumes a backup carries, and what has to stop for each to be read whole. Sockets and caches are not state. */
export const COMPOSE_VOLUMES = [
  { name: "librechat-data", quiesce: [HEAD_CONTAINER] },
  { name: "hindsight-data", quiesce: [HINDSIGHT_CONTAINER] },
  // The messaging sessions: each linked WhatsApp account and each signed-in Telegram account, and the key a person's OpenWA key is checked against. Carried only when the tenant hosts the service.
  { name: "openwa-data", quiesce: [OPENWA_CONTAINER], hosted: "openwa" },
  { name: "telegram-data", quiesce: [TELEGRAM_CONTAINER], hosted: "telegram" },
  { name: "proxy-data", quiesce: [] },
  { name: "proxy-config", quiesce: [] },
];

/** Whether the tenant runs the hosted service a volume belongs to (a volume with no `hosted` is carried always). */
const hostsService = (tenant, spec) => !spec.hosted || (tenant?.servers ?? []).some((s) => s?.hosted?.kind === spec.hosted);

/** A tar of `paths` under `base`, read here when this process can, else through a throwaway container that mounts `base` read-only. */
export function treeSource({ base, paths, excludes = [] }, { docker, image, what }) {
  if (readable(base)) {
    return docker.source(["-C", base, "--numeric-owner", ...excludes.map((e) => `--exclude=${e}`), "-cf", "-", "--", ...paths], `reading ${what}`, { cmd: "tar", okCodes: [0, 1] });
  }
  if (!image) throw new Error(`backup: ${base} cannot be read from here, and this service may not start a container that reads it`);
  return docker.tarPathsOut(base, image, { paths, excludes, what });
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
  return { meta, open: () => treeSource({ base, paths: present, excludes }, { docker, image: through, what: `${key} (${base})` }) };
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

/** A docker volume's files, with the labels it carries (a made browser profile is nothing but these). */
export async function volumeStep({ key, volume, logical, role, image, embedding }, { docker }) {
  const labels = await docker.volumeLabels(volume);
  if (labels === null) return null;
  const meta = { kind: "volume", key, volume, role, labels };
  if (logical) meta.logical = logical;
  // Hindsight's vectors belong to the model that made them: a restore onto a release that configures another is refused (`restore.mjs`).
  if (embedding) meta.embedding = embedding;
  return { meta, open: () => docker.tarVolumeOut(volume, image) };
}

/** `[{ volume, profile, labels }]` for the browser profile volumes (and their workspaces) the tenant owns. */
export async function browserVolumes({ tenantId }, { docker }) {
  const names = await docker.listVolumes({ [BROWSER_OWNER_LABEL]: "true", [BROWSER_TENANT_LABEL]: tenantId });
  const out = [];
  for (const volume of names.sort()) {
    const labels = (await docker.volumeLabels(volume)) ?? {};
    out.push({ volume, profile: labels[BROWSER_PROFILE_LABEL] ?? null, labels });
  }
  return out;
}

/** Entries of the stateful parts of the admin side of a compose installation, in the order a restore wants them. */
export async function installPlan(ctx, { docker, visible }) {
  const image = ctx.helperImage;
  const deps = { docker, image, visible };
  const groups = [];
  const steps = [];
  const add = (step) => { if (step) steps.push(step); };

  add(await historyStep({ tenantsRoot: ctx.tenantsRoot, id: ctx.tenantId }, deps));
  add(await treeStep({ key: "tenant", base: ctx.tenantsRoot, paths: [ctx.tenantId], excludes: [".git"] }, deps));
  add(await treeStep({ key: "config", base: ctx.configHome, paths: ["vault.key", "vault-keys", `identity/${ctx.tenantId}.key`, `audit/${ctx.tenantId}.key`, "librechat-vapid.json", "librechat-inbox.token"] }, deps));
  add(await treeStep({ key: "credentials", base: ctx.credentialRoot, whole: true }, deps));
  add(await treeStep({ key: "credentials-shared", base: ctx.clientsDir, paths: sharedCredentialPaths(ctx) }, deps));
  add(await treeStep({ key: "skills", base: ctx.skillsDir, whole: true }, deps));
  if (ctx.svcSkillsDir && ctx.svcSkillsDir !== ctx.skillsDir && steps.every((st) => st.meta.key !== "skills")) add(await treeStep({ key: "skills", base: ctx.svcSkillsDir, whole: true }, deps));
  add(await treeStep({ key: "artifacts", base: ctx.artifactsDir, whole: true }, deps));
  // Every person's workspace files. The service writes them live, like the artifacts, so they are read without stopping anything.
  add(await treeStep({ key: "workspace", base: ctx.workspaceDir, whole: true }, deps));
  add(await treeStep({ key: "push", base: ctx.pushDir, whole: true }, deps));
  add(await treeStep({ key: "state", base: ctx.stateDir, paths: adminStatePaths(ctx.stateDir) }, deps));
  add(await treeStep({ key: "svc-state", base: ctx.svcState, whole: true, excludes: ["./agent-pickup/worktrees"] }, deps));
  groups.push({ quiesce: [], steps: steps.splice(0) });

  // The head's own files and database: read while the head is stopped, so that a conversation is never half in the dump and its upload not yet on disk.
  add(await treeStep({ key: "data", base: ctx.dataDir, paths: ["images", "uploads", "gws", "gws-accounts", "subscription-proxy"] }, deps));
  add(mongoStep({ ...ctx.mongo }, deps));
  const own = new Map(COMPOSE_VOLUMES.map((v) => [v.name, v]));
  for (const logical of ctx.composeVolumes) {
    if (!own.has(logical)) continue;
    const spec = own.get(logical);
    if (spec.quiesce[0] !== HEAD_CONTAINER) continue;
    add(await volumeStep({ key: `compose:${logical}`, volume: `${ctx.project}_${logical}`, logical, role: "compose", image }, deps));
  }
  groups.push({ quiesce: [HEAD_CONTAINER], steps: steps.splice(0) });

  for (const logical of ctx.composeVolumes) {
    const spec = own.get(logical);
    if (!spec || spec.quiesce[0] === HEAD_CONTAINER || !hostsService(ctx.tenant, spec)) continue;
    const embedding = logical === "hindsight-data" ? readStamp(ctx.stateDir) ?? embeddingOf(existsSync(join(ctx.stateDir, "hindsight.env")) ? readFileSync(join(ctx.stateDir, "hindsight.env"), "utf8") : null) : null;
    const step = await volumeStep({ key: `compose:${logical}`, volume: `${ctx.project}_${logical}`, logical, role: "compose", image, embedding }, deps);
    if (step) groups.push({ quiesce: spec.quiesce, steps: [step] });
  }

  // A browser profile: stopped while its volume is read and left stopped: the broker wakes it on the next call, and a restart here would leave it up outside the broker's idle clock.
  for (const { volume, profile, labels } of await browserVolumes({ tenantId: ctx.tenantId }, deps)) {
    const step = await volumeStep({ key: `browser:${volume}`, volume, role: "browser", image }, deps);
    if (!step) continue;
    const containers = profile ? await docker.runningWithLabels({ [BROWSER_TENANT_LABEL]: ctx.tenantId, [BROWSER_PROFILE_LABEL]: profile }) : [];
    step.meta.labels = labels;
    groups.push({ quiesce: containers, steps: [step], leaveStopped: true });
  }
  return groups.filter((g) => g.steps.length);
}

/** The files of the admin's state directory a restore needs: what `render` does not write again. */
export function adminStatePaths(stateDir) {
  const wanted = ["agents.json", "browser-gate.key", "broker.key", "sandbox-egress.key", "sandbox-jobs.key", "settings", "pages", "watch", "skills"];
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
