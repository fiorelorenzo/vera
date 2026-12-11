// LOR-779: the login an installation pulls its releases with. A private registry (a GHCR package is private until its owner publishes it) wants a user and a token that may
// read packages. The person gives them to `install.sh` once (ASSISTANT_REGISTRY_USER and ASSISTANT_REGISTRY_TOKEN); the installer keeps them as one credential file of the
// installation (0600, in the directory only the installer and the Settings service mount), so that `assistant update` and the Settings area can look for and pull the next
// release without being given them again. A Docker login of the engine is made from it in a temporary directory for the length of a pull and removed after (the logout):
// nothing is written to anyone's own `~/.docker`.
import { existsSync, mkdtempSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REGISTRY_LOGIN = "registry-login";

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
 * With no login, `fn` runs with an empty environment: a public registry or images already here need none.
 * @param {{ registry: string | undefined, login: { user: string, token: string } | null, exec: (cmd: string, args: string[], opts?: any) => Promise<{ code: number, stdout: string, stderr: string }> }} args
 */
export async function withDockerLogin({ registry, login, exec }, fn) {
  if (!registry || !login) return fn({});
  const dir = mkdtempSync(join(tmpdir(), "assistant-registry-login-"));
  try {
    chmodSync(dir, 0o700);
    const env = { DOCKER_CONFIG: dir };
    const host = registry.split("/")[0];
    const r = await exec("docker", ["login", host, "-u", login.user, "--password-stdin"], { input: login.token, env });
    if (r.code !== 0) throw new Error(`the registry ${host} refused the login of ${login.user}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
    return await fn(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
