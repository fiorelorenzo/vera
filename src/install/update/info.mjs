// LOR-779: what an installation can say about its releases without asking Docker: the one it runs, the one a rollback goes back to, how the last update went, and (from the
// registry alone, over HTTP) the newest one published. `assistant version` prints this and the Settings area shows it, from the same functions.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvFile } from "../install.mjs";
import { createRegistry } from "./registry.mjs";
import { readRegistryLogin } from "./login.mjs";
import { compareVersions } from "./release.mjs";
import { currentRecord, previousRecord, readJson, updatePaths } from "./state.mjs";

/** `install.env` of an installation, with what an environment names over it. An empty value in the environment is no value: a script that passes a name it was not given must not hide the file's. */
export function installSettings(installEnvFile, env = process.env) {
  const file = existsSync(installEnvFile) ? parseEnvFile(readFileSync(installEnvFile, "utf8")) : {};
  for (const [key, value] of Object.entries(env)) if (key.startsWith("ASSISTANT_") && value) file[key] = value;
  return file;
}

/**
 * The release an installation runs, the one before it and the last update's status.
 * @param {{ state: string, installEnv: Record<string, string> }} where
 */
export function installationInfo({ state, installEnv }) {
  const running = currentRecord({ state, installEnv });
  const previous = previousRecord(state);
  const status = readJson(updatePaths(state).status);
  return { running, previous, status };
}

/**
 * A registry client from an installation's settings and credentials (the login the installer kept, else the one in the environment).
 * @returns {ReturnType<typeof createRegistry> | null} null when the installation names no registry
 */
export function registryOf({ installEnv, credentialDir, env = process.env, fetch: fetchImpl = fetch }) {
  const registry = installEnv.ASSISTANT_REGISTRY;
  if (!registry) return null;
  const login = env.ASSISTANT_REGISTRY_USER && env.ASSISTANT_REGISTRY_TOKEN ? { user: env.ASSISTANT_REGISTRY_USER, token: env.ASSISTANT_REGISTRY_TOKEN } : readRegistryLogin(credentialDir);
  return createRegistry({ registry, user: login?.user, token: login?.token, fetch: fetchImpl, insecure: env.ASSISTANT_REGISTRY_INSECURE === "1" });
}

/** The newest release published, as `{ version, digest, release }`, or `{ error }` in words when the registry could not be asked. */
export async function newestOf(registry) {
  try {
    const found = await registry.newest();
    return found ? { version: found.release.version, digest: found.digest, release: found.release } : { version: null };
  } catch (err) {
    return { error: String(err.message ?? err).replace(/\s+/g, " ").slice(0, 300) };
  }
}

/** Whether `newest` is newer than what runs (an installation of no version is older than any). */
export const isNewer = (running, newest) => Boolean(newest) && (running === null || compareVersions(newest, running) > 0);

/** The file the last look at the registry is kept in, so a page that loads does not ask the registry every time. */
export const newestFile = (state) => join(updatePaths(state).dir, "newest.json");
