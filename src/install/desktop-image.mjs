// The desktop's image is no service's image, so `docker compose up` never fetches it: an `up` that finds `features.desktop` on and the image missing fetches it
// itself, before anything is started, with the installation's own registry login. That is also how turning desktops on from Settings downloads it (the apply of a
// switch is `veractl up`), through the Settings guard, which lets the release's image be pulled.
import { join } from "node:path";
import { realExec } from "./cli.mjs";
import { isDigestRef } from "./update/release.mjs";
import { pullLogin, withDockerLogin } from "./update/login.mjs";
import { installSettings } from "./update/info.mjs";
import { clientsDir, installEnvFile } from "../tenant/install.mjs";

/** How a failure begins: the Settings service reads it in a step's output, to say in its own words what went wrong. */
export const DESKTOP_IMAGE_FAILED = "the desktop image could not be downloaded";
export const DESKTOP_IMAGE_NO_ROOM = `${DESKTOP_IMAGE_FAILED}: no room left for it`;

const NO_ROOM = /no space left on device|not enough space|disk quota exceeded/i;

/**
 * @param {{ tenantId: string, ref: string | undefined }} args `ref` is `VERA_DESKTOP_IMAGE` as rendered. Only a reference pinned by digest is fetched: a local
 *   tag was built or loaded by the operator, and no registry has it.
 * @param {(line: string) => void} log
 * @returns {Promise<void>} throws when the image is not here and could not be fetched
 */
export async function fetchDesktopImage({ tenantId, ref }, log = console.log, { exec = realExec, env = process.env, clients = clientsDir(), login = pullLogin } = {}) {
  if (!ref || !isDigestRef(ref)) return;
  if ((await exec("docker", ["image", "inspect", ref])).code === 0) return;
  log(`downloading the desktop image: ${ref}`);
  let why;
  try {
    const registry = installSettings(installEnvFile(env), env).VERA_REGISTRY || ref.slice(0, ref.indexOf("/"));
    const given = await login({ registry, credentialDir: join(clients, tenantId), env, log });
    // Written as a file, not `docker login`: the Settings guard has no login route, and the pull carries the credential itself.
    const pulled = await withDockerLogin({ registry, login: given, exec, verify: false }, (dockerEnv) => exec("docker", ["pull", "--quiet", ref], { env: dockerEnv }));
    if (pulled.code === 0) return;
    why = (pulled.stderr || pulled.stdout).trim().split("\n").pop();
  } catch (error) {
    why = error.message;
  }
  throw new Error(`${NO_ROOM.test(why) ? DESKTOP_IMAGE_NO_ROOM : DESKTOP_IMAGE_FAILED} (${why}). Nothing was restarted: apply again once that is fixed, or turn features.desktop off`);
}
