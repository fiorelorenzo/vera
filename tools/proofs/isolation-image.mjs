// LOR-769: the Docker-in-Docker image the isolation proof runs in, pinned by tag and digest, and when it is pulled.
// A tag moves and Docker Hub rations anonymous pulls, so the image is pulled only when this machine does not already hold the pinned digest: a runner that has
// run the proof once never asks the registry again, and a rate limit cannot turn the trunk red.

export const DIND_TAG = "docker:29-dind";
export const DIND_DIGEST = "sha256:9e79b879b177fbd72c34376a3dd3d91747da5db49e1f560f76aea59561471977";
export const DIND_IMAGE = `${DIND_TAG}@${DIND_DIGEST}`;

/** The digests of `docker image inspect --format '{{json .RepoDigests}}'`, `[]` for an image that is not here or an answer that is not that list. */
export function digestsOf(inspectJson) {
  try {
    const list = JSON.parse(inspectJson);
    return Array.isArray(list) ? list.map((d) => String(d).split("@")[1]).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** Whether the pinned image has to be pulled: only when the digest it names is not among the local image's. */
export const needsPull = (localRepoDigestsJson, digest = DIND_DIGEST) => !digestsOf(localRepoDigestsJson).includes(digest);
