// Copies a published release into another registry, such as a client's own ECR (`node deploy/install/release.mjs mirror`). Every image keeps its digest, so what an
// installation runs from the mirror is byte for byte what was published; only the release manifest is made again, naming the images at their new addresses.
// `docker buildx imagetools create` copies registry to registry with the logins of the person's own `docker`, every platform of an index included.
import { IMAGE_REPOS, RELEASE_REPO, releaseFromLabels } from "./release.mjs";
import { publishRelease } from "./publish.mjs";

/**
 * @param {{ from: string, to: string, version: string, exec: (cmd: string, args: string[], opts?: { input?: string }) => Promise<{ code: number, stdout: string, stderr: string }>, log?: (line: string) => void }} args
 */
export async function mirrorRelease({ from, to, version, exec, log = () => {} }) {
  const source = String(from).replace(/\/+$/, "");
  const target = String(to).replace(/\/+$/, "");
  const run = async (args, what) => {
    const result = await exec("docker", args);
    if (result.code !== 0) throw new Error(`${what} failed: ${(result.stderr || result.stdout).trim().split("\n").pop()}`);
    return result.stdout.trim();
  };
  const manifest = `${source}/${RELEASE_REPO}:${version}`;
  await run(["pull", manifest], `reading release ${version} from ${source}`);
  const release = releaseFromLabels(JSON.parse(await run(["image", "inspect", "--format", "{{json .Config.Labels}}", manifest], `reading ${manifest}`)));
  if (release.version !== version) throw new Error(`the image tagged ${version} in ${source} says it is release ${release.version}`);
  const images = {};
  for (const [kind, ref] of Object.entries(release.images)) {
    const digest = ref.slice(ref.indexOf("@") + 1);
    const tag = `${target}/${IMAGE_REPOS[kind]}:${version}`;
    log(`copying ${ref} to ${tag} ...`);
    // Without `--prefer-index=false` a single-platform image is wrapped in a new index, which has another digest.
    await run(["buildx", "imagetools", "create", "--prefer-index=false", "-t", tag, ref], `copying ${kind}`);
    const copied = await run(["buildx", "imagetools", "inspect", "--format", "{{.Manifest.Digest}}", tag], `reading back ${tag}`);
    if (copied !== digest) throw new Error(`${tag} has digest ${copied}, not the release's ${digest}: nothing of the release was published to ${target}`);
    images[kind] = `${target}/${IMAGE_REPOS[kind]}@${digest}`;
  }
  return publishRelease({ registry: target, version, images, from: release.from, ...(release.created ? { now: () => new Date(release.created) } : {}), exec, log });
}
