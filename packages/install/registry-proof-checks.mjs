// LOR-752: the judgements the registry proof (`registry-proof.mjs`) makes about what it read, apart from the docker calls, so that they are tested on their own.

/** The two environment variables an install reads a private registry's login from. Throws naming the variable that is missing, never a value. */
export function registryCredentials(env) {
  for (const name of ["ASSISTANT_REGISTRY_USER", "ASSISTANT_REGISTRY_TOKEN"]) {
    if (!env[name]) throw new Error(`${name} is not set: the proof installs from a private registry with the login a person gives install.sh`);
  }
  return { user: env.ASSISTANT_REGISTRY_USER, token: env.ASSISTANT_REGISTRY_TOKEN };
}

/** `ghcr.io/owner` for a prefix that may carry a scheme or a trailing slash; the host is what `docker login` is given. */
export function registryHost(prefix) {
  const trimmed = String(prefix).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!trimmed) throw new Error("a registry prefix is needed (ghcr.io/<owner>)");
  return trimmed;
}

/**
 * Whether the host was empty before the install: `docker images` of a fresh engine lists nothing, so any line is an image this run did not pull from the registry.
 * @param {string} imagesOutput `docker images --format '{{.Repository}}:{{.Tag}}'`
 * @returns {string[]} the images found
 */
export function imagesFound(imagesOutput) {
  return imagesOutput.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * The images of a release that the engine holds without a digest from the registry: an image loaded or built here has no registry digest at all, so each ref of the
 * release must be among the repo digests of what the engine ended up with.
 * @param {string[]} releaseRefs `<repo>@sha256:<digest>`, as the release names them
 * @param {Record<string, string[]>} repoDigestsByRef what `docker image inspect --format '{{json .RepoDigests}}'` said for each ref
 * @returns {string[]} the refs that were not pulled from the registry
 */
export function notPulledFromRegistry(releaseRefs, repoDigestsByRef) {
  return releaseRefs.filter((ref) => !(repoDigestsByRef[ref] ?? []).includes(ref));
}

/** The docker CLI prints a token it was given only if it is asked to; a proof's own log must not hold one either. */
export function leaks(log, token) {
  return token.length >= 8 && log.includes(token);
}
