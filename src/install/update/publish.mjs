// publishing a release (`node deploy/install/release.mjs publish`): every image of it is pushed under `<registry>/<name>:<version>`, its digest is read from what
// the registry answered to the push (not from a local tag, which is only a name), and the manifest image `<registry>/vera-release:<version>` that carries the set is built
// from nothing and pushed last. A release exists only once that last image does, so a release is never half published.
import { IMAGE_REPOS, KINDS, OPTIONAL_KINDS, RELEASE_REPO, isVersion, releaseDockerfile, validateRelease } from "./release.mjs";

/** `docker push` prints `<tag>: digest: sha256:<64 hex> size: <n>` when the registry took the image. */
export function digestOfPush(output) {
  const m = /digest:\s*(sha256:[0-9a-f]{64})/.exec(output);
  if (!m) throw new Error(`the push printed no digest: ${output.trim().split("\n").slice(-2).join(" | ")}`);
  return m[1];
}

/**
 * @param {{ registry: string, version: string, images: Partial<Record<"head" | "services" | "worker" | "browser" | "sandbox" | "sandbox-chrome" | "runner" | "runner-chrome", string>>, from?: string, source?: string, now?: () => Date,
 *   exec: (cmd: string, args: string[], opts?: { input?: string }) => Promise<{ code: number, stdout: string, stderr: string }>, log?: (line: string) => void }} args
 *   `images` are what to publish, each a local image (tagged, or by id) or a reference already pinned by digest, which is kept as it is.
 * @returns {Promise<{ release: import("./release.mjs").Release, digest: string, ref: string }>}
 */
export async function publishRelease({ registry, version, images, from, source, now = () => new Date(), exec, log = () => {} }) {
  if (!isVersion(version)) throw new Error(`"${version}" is not a release version (1.4.0, or 1.4.0-rc.1)`);
  const prefix = String(registry).replace(/\/+$/, "");
  if (!prefix) throw new Error("a registry prefix is needed (ghcr.io/<owner>)");
  for (const kind of KINDS) if (!images[kind] && !OPTIONAL_KINDS.includes(kind)) throw new Error(`no ${kind} image to publish (--${kind} <image>)`);
  const pinned = {};
  for (const kind of KINDS) {
    const local = images[kind];
    if (!local) continue;
    if (/@sha256:[0-9a-f]{64}$/.test(local)) {
      pinned[kind] = local;
      continue;
    }
    const target = `${prefix}/${IMAGE_REPOS[kind]}:${version}`;
    const tagged = await exec("docker", ["tag", local, target]);
    if (tagged.code !== 0) throw new Error(`tagging ${local} as ${target} failed: ${(tagged.stderr || tagged.stdout).trim()}`);
    log(`pushing ${target} ...`);
    const pushed = await exec("docker", ["push", target]);
    if (pushed.code !== 0) throw new Error(`pushing ${target} failed: ${(pushed.stderr || pushed.stdout).trim().split("\n").pop()}`);
    pinned[kind] = `${prefix}/${IMAGE_REPOS[kind]}@${digestOfPush(pushed.stdout + pushed.stderr)}`;
    log(`${kind}: ${pinned[kind]}`);
  }
  const release = validateRelease({ version, images: pinned, ...(from ? { from } : {}), created: now().toISOString() });
  const ref = `${prefix}/${RELEASE_REPO}:${version}`;
  const built = await exec("docker", ["build", "-t", ref, "-"], { input: releaseDockerfile(release, { source }) });
  if (built.code !== 0) throw new Error(`building the release image failed: ${(built.stderr || built.stdout).trim().split("\n").slice(-3).join(" | ")}`);
  log(`pushing ${ref} ...`);
  const pushed = await exec("docker", ["push", ref]);
  if (pushed.code !== 0) throw new Error(`pushing ${ref} failed: ${(pushed.stderr || pushed.stdout).trim().split("\n").pop()}`);
  return { release, digest: digestOfPush(pushed.stdout + pushed.stderr), ref };
}
