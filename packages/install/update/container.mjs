// LOR-779: how a container of the product's own image is started to work on the installation: `docker run` with the installation's root and the engine's socket mounted at
// the paths they have on the machine, as `install.sh` starts the installer. The update does this for the release being put in place (its render, its sync, its `doctor`, the
// product files it carries) and for the updater itself, which is such a container too.
import { join } from "node:path";

/**
 * The `docker run` argument list.
 * @param {{ root: string, image: string, gid?: string, env?: Record<string, string>, argv: string[] }} args
 */
export function containerArgs({ root, image, gid = "0", env = {}, argv }) {
  const envs = { HOME: join(root, "admin"), ASSISTANT_SVC_HOME: join(root, "home"), ASSISTANT_ROOT: root, ASSISTANT_REPO_ROOT: join(root, "product"), DOCKER_GID: gid, ...env };
  return ["run", "--rm", "--network", "host", "--user", "1000:1000", "--group-add", gid, "-v", `${root}:${root}`, "-v", "/var/run/docker.sock:/var/run/docker.sock", ...Object.entries(envs).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image, ...argv];
}
