// The login an installation pulls its releases with. A private registry (a GHCR package is private until its owner publishes it) wants a user and a token that may
// read packages. The person gives them to `install.sh` once (VERA_REGISTRY_USER and VERA_REGISTRY_TOKEN); the installer keeps them as one credential file of the
// installation (0600, in the directory only the installer and the Settings service mount), so that `veractl update` and the Settings area can look for and pull the next
// release without being given them again. A Docker login of the engine is made from it in a temporary directory for the length of a pull and removed after (the logout):
// nothing is written to anyone's own `~/.docker`.
import { existsSync, mkdtempSync, readFileSync, rmSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ecrLogin, ecrRegion } from "./ecr.mjs";

export const REGISTRY_LOGIN = "registry-login";

/**
 * The login a pull is made with, asked for at the time of the pull: the one this run was given, else, for an Amazon ECR registry, a fresh token from the host's
 * instance role (the kept one is dead after 12 hours: `ecr.mjs`), else the one the installer kept. A host with no role keeps to the kept one.
 * @param {{ registry: string | undefined, credentialDir: string, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} args
 * @returns {Promise<{ user: string, token: string } | null>}
 */
export async function pullLogin({ registry, credentialDir, env = process.env, fetch: fetchImpl, log = console.log }) {
  if (env.VERA_REGISTRY_USER && env.VERA_REGISTRY_TOKEN) return { user: env.VERA_REGISTRY_USER, token: env.VERA_REGISTRY_TOKEN };
  const kept = readRegistryLogin(credentialDir);
  if (!ecrRegion(registry)) return kept;
  try {
    return await ecrLogin({ registry, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  } catch (err) {
    if (kept) {
      // The kept one is an ECR token, most likely ended: without this line the only error a person sees is the registry refusing it.
      log(`no fresh ECR token, using the stored login: ${err.message}`);
      return kept;
    }
    throw err;
  }
}

/** @returns {{ user: string, token: string } | null} */
export function readRegistryLogin(credentialDir) {
  const file = join(credentialDir, REGISTRY_LOGIN);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const user = text.match(/^user:\s*(.+)$/m)?.[1]?.trim();
  const token = text.match(/^token:\s*(.+)$/m)?.[1]?.trim();
  return user && token ? { user, token } : null;
}

/**
 * Runs `fn(env)` with `DOCKER_CONFIG` pointing at a login to `registry`'s host made from `login` (the token on stdin, never an argument), and removes the directory after.
 * With no login, `fn` runs with an empty environment: a public registry or images already here need none. `verify: false` writes the login as `docker login` would
 * have and asks the engine nothing, for a client whose engine is behind a guard that has no login route.
 * @param {{ registry: string | undefined, login: { user: string, token: string } | null, exec: (cmd: string, args: string[], opts?: any) => Promise<{ code: number, stdout: string, stderr: string }>, verify?: boolean }} args
 */
export async function withDockerLogin({ registry, login, exec, verify = true }, fn) {
  if (!registry || !login) return fn({});
  const dir = mkdtempSync(join(tmpdir(), "vera-registry-login-"));
  try {
    chmodSync(dir, 0o700);
    const env = { DOCKER_CONFIG: dir };
    const host = registry.split("/")[0];
    if (!verify) {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: { [host]: { auth: Buffer.from(`${login.user}:${login.token}`).toString("base64") } } }), { mode: 0o600 });
      return await fn(env);
    }
    const r = await exec("docker", ["login", host, "-u", login.user, "--password-stdin"], { input: login.token, env });
    if (r.code !== 0) throw new Error(`the registry ${host} refused the login of ${login.user}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
    return await fn(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
