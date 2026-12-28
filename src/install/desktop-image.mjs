// The desktop's image is no service's image, so `docker compose up` never fetches it: an `up` that finds `features.desktop` on and the image missing fetches it
// itself, with the installation's own registry login. That is also how turning desktops on from Settings downloads it (the apply of a switch is `veractl up`),
// through the Settings guard, which lets the release's image be pulled. A failure stops nothing: the rest starts, desktops stay unavailable, what went wrong is
// kept in the state directory for the doctor and Settings to say, and the next `up` tries again.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realExec } from "./cli.mjs";
import { isDigestRef } from "./update/release.mjs";
import { pullLogin, withDockerLogin } from "./update/login.mjs";
import { installSettings, registryOf } from "./update/info.mjs";
import { updatePaths, writeJson } from "./update/state.mjs";
import { clientsDir, installEnvFile } from "../tenant/install.mjs";

const PROBLEM_FILE = "desktop-image.json";
const NO_ROOM = /no space left on device|not enough space|disk quota exceeded/i;
/** The words of the Settings guard's refusals (`docker-guard.mjs`): it lets the release's images through, not one the operator named. */
const GUARDED = /docker-guard:/;

/**
 * What the last `up` found wrong with the desktop image, or null. `reason`: `none` (no image is named), `download`, `room` (the disk), or `host` (an image the operator
 * named, which the Settings guard does not let be looked at: `veractl up` on the host does).
 * @returns {{ reason: "none" | "download" | "room" | "host", why: string } | null}
 */
export function desktopImageProblem(outDir) {
  try {
    return JSON.parse(readFileSync(join(outDir, PROBLEM_FILE), "utf8"));
  } catch {
    return null;
  }
}

/** Keeps what is wrong with the image for the doctor and Settings to say, or forgets it (`problem` null). */
export function noteDesktopProblem(outDir, problem) {
  const file = join(outDir, PROBLEM_FILE);
  if (problem) writeFileSync(file, JSON.stringify(problem));
  else rmSync(file, { force: true });
}

/**
 * The desktop image the published release `version` names, by digest. The manifest has to be the installed release's own: its services image is the one that runs.
 * @returns {Promise<string | undefined>} undefined for a release that has none
 */
export async function releaseDesktopImage({ version, services, installEnv, credentialDir, env = process.env, registry = registryOf({ installEnv, credentialDir, env }) }) {
  if (!registry) throw new Error("install.env names no registry (VERA_REGISTRY)");
  const { release } = await registry.release(version);
  if (services && release.images.services.split("@")[1] !== services.split("@")[1]) throw new Error(`the registry's release ${version} is not the one installed`);
  return release.images.desktop;
}

/**
 * Adds the desktop image to the record of the running release where it is missing: an updater of a release from before desktops reads the new manifest and drops the
 * image it does not know. Done whether desktops are on or not, so that the Settings guard is told of the image before somebody turns them on. Never throws.
 */
export async function completeReleaseRecord({ tenantId, outDir }, log = console.log, { env = process.env, clients = clientsDir(), registry } = {}) {
  const file = updatePaths(outDir).release;
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (!record.version || record.images?.desktop) return;
  try {
    const installEnv = installSettings(installEnvFile(env), env);
    const desktop = await releaseDesktopImage({ version: record.version, services: record.images?.services, installEnv, credentialDir: join(clients, tenantId), env, ...(registry ? { registry } : {}) });
    if (desktop) writeJson(file, { ...record, images: { ...record.images, desktop } });
  } catch (error) {
    log(`the desktop image of release ${record.version} could not be read from the registry: ${error.message}`);
  }
}

/**
 * @param {{ tenantId: string, outDir: string, on: boolean, ref: string | undefined }} args `on` is `features.desktop`, `ref` is `VERA_DESKTOP_IMAGE` as rendered. Only a
 *   reference pinned by digest is fetched: a local tag was built or loaded by the operator, and no registry has it.
 */
export async function fetchDesktopImage({ tenantId, outDir, on, ref }, log = console.log, { exec = realExec, env = process.env, clients = clientsDir(), login = pullLogin } = {}) {
  const keep = (reason, why) => {
    log(`warning: desktops are on and ${reason === "host" ? "their image cannot be checked from here" : "do not open"}: ${why}. The next apply tries again`);
    noteDesktopProblem(outDir, { reason, why });
  };
  const fine = () => noteDesktopProblem(outDir, null);
  if (!on) return fine();
  if (!ref) return keep("none", "there is no desktop image: the release's could not be read and install.env names none (VERA_DESKTOP_IMAGE_REF)");
  if (!isDigestRef(ref)) return fine();
  const inspected = await exec("docker", ["image", "inspect", ref]);
  if (inspected.code === 0) return fine();
  if (GUARDED.test(inspected.stderr)) return keep("host", `${ref} is pulled by \`veractl up\` on the host`);
  log(`downloading the desktop image: ${ref}`);
  let why;
  try {
    const registry = installSettings(installEnvFile(env), env).VERA_REGISTRY || ref.slice(0, ref.indexOf("/"));
    const given = await login({ registry, credentialDir: join(clients, tenantId), env, log });
    // Written as a file, not `docker login`: the Settings guard has no login route, and the pull carries the credential itself.
    const pulled = await withDockerLogin({ registry, login: given, exec, verify: false }, (dockerEnv) => exec("docker", ["pull", "--quiet", ref], { env: dockerEnv }));
    if (pulled.code === 0) return fine();
    why = (pulled.stderr || pulled.stdout).trim().split("\n").pop();
  } catch (error) {
    why = error.message;
  }
  keep(NO_ROOM.test(why) ? "room" : "download", `the desktop image could not be downloaded (${why})`);
}
