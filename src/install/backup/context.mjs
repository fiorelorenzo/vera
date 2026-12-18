// Where everything stateful of one installation is, read from the installation itself. `veractl render` writes
// `<state>/compose.env`, which names the directories (`VERA_DATA`, `VERA_PUSH_STATE`, `VERA_SKILLS`, `VERA_ARTIFACTS`, the two
// homes, the tenant and the credentials), so a backup and a restore never re-derive a path another part of the product also derives: they read the
// file the project itself runs from.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { credentialRootFor } from "../../render/render-env.mjs";
import { parseEnvFile } from "../install.mjs";

export const MONGO_CONTAINER = "vera-mongo";
export const HINDSIGHT_CONTAINER = "vera-hindsight";
export const BROWSER_OWNER_LABEL = "com.vera.browser";
export const BROWSER_TENANT_LABEL = "com.vera.browser.tenant";

/** An installation this product cannot back up, in words that say what to do. */
export class ContextError extends Error {
  constructor(message) {
    super(message);
    this.name = "ContextError";
  }
}

const isPlaceholder = (path) => !path || /-none$/.test(path);

/** The `mongodb://` address of the head's database, as the user, password and database a client needs; `user` is empty when it does not authenticate. */
export function mongoAddress(uri) {
  try {
    const u = new URL(uri);
    return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), db: u.pathname.replace(/^\//, "") || "LibreChat" };
  } catch {
    return { user: "", password: "", db: "LibreChat" };
  }
}

/** The project name and the volume names of `compose.yml`, so a volume is never named by a copy of its name in this file. */
export function composeVolumes(composeFile) {
  const doc = parseYaml(readFileSync(composeFile, "utf8"));
  const image = String(doc.services?.mongodb?.image ?? "");
  const hindsight = doc.services?.hindsight?.image;
  return { project: String(doc.name ?? "vera"), volumes: Object.keys(doc.volumes ?? {}), mongoImage: image.startsWith("mongo:") ? image : null, hindsightImage: typeof hindsight === "string" ? hindsight : null };
}

/** Raw tenant file fields this module needs, from the tenant's own directory. */
export function readTenantFile(tenantDir) {
  const file = join(tenantDir, "tenant.yaml");
  if (!existsSync(file)) throw new ContextError(`there is no tenant file at ${file}`);
  const tenant = parseYaml(readFileSync(file, "utf8"));
  if (tenant === null || typeof tenant !== "object" || typeof tenant.id !== "string") throw new ContextError(`${file} has no tenant id`);
  return tenant;
}

/** The ids of the tenants under a tenants root (a directory with a `tenant.yaml`). */
export function tenantsUnder(tenantsRoot) {
  if (!existsSync(tenantsRoot)) return [];
  return readdirSync(tenantsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(tenantsRoot, e.name, "tenant.yaml")))
    .map((e) => e.name)
    .sort();
}

/**
 * The context of a compose installation, from its rendered state directory.
 * @param {{ stateDir: string }} where
 */
export function installContext({ stateDir }) {
  const envFile = join(stateDir, "compose.env");
  if (!existsSync(envFile)) throw new ContextError(`${stateDir} is not the state of an installation made by \`veractl install\` (it has no compose.env)`);
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  for (const name of ["VERA_HOME", "VERA_SVC_HOME", "VERA_CONFIG_HOME", "VERA_TENANT_ID", "VERA_TENANT_DIR", "VERA_CLIENTS_DIR", "VERA_DATA", "VERA_PUSH_STATE", "VERA_REPO"]) {
    if (!env[name]) throw new ContextError(`${envFile} does not name ${name}: this installation was made by an older version; run \`veractl render\` and try again`);
  }
  const tenantId = env.VERA_TENANT_ID;
  const tenant = readTenantFile(env.VERA_TENANT_DIR);
  const composeFile = join(env.VERA_REPO, "deploy", "compose", "compose.yml");
  const compose = composeVolumes(composeFile);
  const svcHome = env.VERA_SVC_HOME;
  return {
    kind: "install",
    tenantId,
    tenant,
    stateDir,
    composeEnvFile: envFile,
    composeFile,
    composeArgs: ["compose", "-f", composeFile, "--project-directory", stateDir, "--env-file", envFile],
    project: compose.project,
    composeVolumes: compose.volumes,
    mongoImage: compose.mongoImage,
    // The Hindsight this installation's release runs: the only one a dump of Hindsight's database is loaded into (`restore.mjs`).
    hindsightImage: compose.hindsightImage,
    helperImage: env.VERA_SERVICES_IMAGE || compose.mongoImage,
    home: env.VERA_HOME,
    svcHome,
    configHome: env.VERA_CONFIG_HOME,
    tenantsRoot: dirname(env.VERA_TENANT_DIR),
    tenantDir: env.VERA_TENANT_DIR,
    clientsDir: env.VERA_CLIENTS_DIR,
    credentialRoot: credentialRootFor(tenant, env.VERA_CLIENTS_DIR),
    dataDir: env.VERA_DATA,
    pushDir: env.VERA_PUSH_STATE,
    skillsDir: isPlaceholder(env.VERA_SKILLS) ? null : env.VERA_SKILLS,
    // The skills service runs with the services' home, so the working copy it writes is under that one: both are looked at (`sources.mjs`).
    svcSkillsDir: join(svcHome, ".local", "share", "vera", tenantId, "skills"),
    artifactsDir: isPlaceholder(env.VERA_ARTIFACTS) ? null : env.VERA_ARTIFACTS,
    // The workspace service's files: the data directory's `workspace` folder (compose.yml mounts it into the service).
    workspaceDir: env.VERA_DATA ? join(env.VERA_DATA, "workspace") : null,
    svcState: join(svcHome, ".local", "state"),
    mongo: { container: MONGO_CONTAINER, ...mongoAddress(env.VERA_DB_URI ?? "") },
    product: env.VERA_REPO,
  };
}
