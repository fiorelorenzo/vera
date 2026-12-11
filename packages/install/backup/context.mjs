// LOR-778: where everything stateful of one installation is, read from the installation itself. On the compose profile `assistant render` writes
// `<state>/compose.env`, which names the directories (`ASSISTANT_DATA`, `ASSISTANT_PUSH_STATE`, `ASSISTANT_SKILLS`, `ASSISTANT_ARTIFACTS`, the two
// homes, the tenant and the credentials), so a backup and a restore never re-derive a path another part of the product also derives: they read the
// file the project itself runs from. The same shape is built for the one-time import of this box's devbox layout (`devbox.mjs`), whose paths come
// from `install.env`, the environment and the tenant file instead.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { parseEnvFile } from "../install.mjs";

export const MONGO_CONTAINER = "assistant-mongo";
export const HEAD_CONTAINER = "assistant-librechat";
export const HINDSIGHT_CONTAINER = "assistant-hindsight";
export const BROWSER_OWNER_LABEL = "com.assistant.browser";
export const BROWSER_TENANT_LABEL = "com.assistant.browser.tenant";
export const BROWSER_PROFILE_LABEL = "com.assistant.browser.profile";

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
  return { project: String(doc.name ?? "librechat"), volumes: Object.keys(doc.volumes ?? {}), mongoImage: image.startsWith("mongo:") ? image : null };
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
  if (!existsSync(envFile)) throw new ContextError(`${stateDir} is not the state of an installation made by \`assistant install\` (it has no compose.env)`);
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  for (const name of ["ASSISTANT_HOME", "ASSISTANT_SVC_HOME", "ASSISTANT_CONFIG_HOME", "ASSISTANT_TENANT_ID", "ASSISTANT_TENANT_DIR", "ASSISTANT_CLIENTS_DIR", "ASSISTANT_DATA", "ASSISTANT_PUSH_STATE", "ASSISTANT_REPO"]) {
    if (!env[name]) throw new ContextError(`${envFile} does not name ${name}: this installation was made by an older version; run \`assistant render\` and try again`);
  }
  const tenantId = env.ASSISTANT_TENANT_ID;
  const tenant = readTenantFile(env.ASSISTANT_TENANT_DIR);
  const composeFile = join(env.ASSISTANT_REPO, "deploy", "compose", "compose.yml");
  const compose = composeVolumes(composeFile);
  const svcHome = env.ASSISTANT_SVC_HOME;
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
    helperImage: env.ASSISTANT_SERVICES_IMAGE || compose.mongoImage,
    home: env.ASSISTANT_HOME,
    svcHome,
    configHome: env.ASSISTANT_CONFIG_HOME,
    tenantsRoot: dirname(env.ASSISTANT_TENANT_DIR),
    tenantDir: env.ASSISTANT_TENANT_DIR,
    clientsDir: env.ASSISTANT_CLIENTS_DIR,
    credentialRoot: credentialRootFor(tenant, env.ASSISTANT_CLIENTS_DIR),
    dataDir: env.ASSISTANT_DATA,
    pushDir: env.ASSISTANT_PUSH_STATE,
    skillsDir: isPlaceholder(env.ASSISTANT_SKILLS) ? null : env.ASSISTANT_SKILLS,
    // The skills service runs with the services' home, so the working copy it writes is under that one: both are looked at (`sources.mjs`).
    svcSkillsDir: join(svcHome, ".local", "share", "assistant", tenantId, "skills"),
    artifactsDir: isPlaceholder(env.ASSISTANT_ARTIFACTS) ? null : env.ASSISTANT_ARTIFACTS,
    svcState: join(svcHome, ".local", "state"),
    mongo: { container: MONGO_CONTAINER, ...mongoAddress(env.ASSISTANT_DB_URI ?? "") },
    product: env.ASSISTANT_REPO,
  };
}
