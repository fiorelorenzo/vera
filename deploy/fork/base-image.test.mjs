// LOR-752: what `base-image.mjs --push` may be asked, and the label layer a pushed base carries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REVISION_LABEL, parseArgs, publishedBase, registryRef, relabelDockerfile } from "./base-image.mjs";

test("--push takes a registry, is refused without one, and its trailing slash is dropped", () => {
  assert.equal(parseArgs(["--ensure", "--push", "ghcr.io/owner/"]).push, "ghcr.io/owner");
  assert.throws(() => parseArgs(["--push"]), /--push needs a value/);
  assert.throws(() => parseArgs(["--push", "--ensure"]), /--push needs a value/);
  assert.throws(() => parseArgs(["--push", "/"]), /needs a registry prefix/);
});

test("--source and --no-release-tag only make sense in the combinations that publish a release's base", () => {
  assert.throws(() => parseArgs(["--source", "https://github.com/owner/repo"]), /only means something with --push/);
  assert.throws(() => parseArgs(["--push", "ghcr.io/owner", "--no-release-tag"]), /cannot be combined/);
  assert.equal(parseArgs(["--push", "ghcr.io/owner", "--source", "https://github.com/owner/repo"]).source, "https://github.com/owner/repo");
  assert.throws(() => parseArgs(["--publish"]), /unknown argument --publish/);
});

test("a base is published as <registry>/librechat:<base tag>, the name a release and the overlay build look for", () => {
  assert.equal(registryRef("ghcr.io/owner/", "v0.8.8-product.202610191432.a1b2c3d"), "ghcr.io/owner/librechat:v0.8.8-product.202610191432.a1b2c3d");
});

test("the label layer names the repository and refuses a value a Dockerfile would read as syntax", () => {
  assert.equal(relabelDockerfile("assistant-librechat:src-abc", "https://github.com/owner/repo"), 'FROM assistant-librechat:src-abc\nLABEL org.opencontainers.image.source="https://github.com/owner/repo"\n');
  assert.throws(() => relabelDockerfile("x", 'https://x"\nRUN id'), /Dockerfile would read as syntax/);
});

/** A registry that has `librechat:<tag>` with `labels`, behind GHCR's token challenge, or answers `status` to every read. */
function registryFetch({ tag, labels, status }) {
  const manifestDigest = `sha256:${"a".repeat(64)}`;
  const configDigest = `sha256:${"b".repeat(64)}`;
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/token") return Response.json({ token: "t" });
    if (!init.headers?.authorization) return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${u.origin}/token",service="ghcr.io",scope="repository:owner/librechat:pull"` } });
    if (status) return new Response(null, { status });
    if (u.pathname === `/v2/owner/librechat/manifests/${tag}`) {
      return new Response(JSON.stringify({ schemaVersion: 2, config: { digest: configDigest } }), { headers: { "docker-content-digest": manifestDigest } });
    }
    if (u.pathname === `/v2/owner/librechat/blobs/${configDigest}`) return Response.json({ config: { Labels: labels } });
    return new Response(null, { status: 404 });
  };
}

test("a release reuses the base the registry already has for its source tree, and pushes it again otherwise", async () => {
  const tree = "c".repeat(40);
  const tag = "v0.8.8-product.202611231325.ccccccc";
  const ask = (fetch, over = {}) => publishedBase({ prefix: "ghcr.io/owner", baseTag: tag, tree, user: "u", token: "t", fetch, ...over });
  assert.equal(await ask(registryFetch({ tag, labels: { [REVISION_LABEL]: tree } })), `ghcr.io/owner/librechat:${tag}@sha256:${"a".repeat(64)}`);
  assert.equal(await ask(registryFetch({ tag, labels: { [REVISION_LABEL]: "d".repeat(40) } })), null, "the same tag built from another tree is not this source's base");
  assert.equal(await ask(registryFetch({ tag, labels: {} })), null, "nor one with no revision label");
  assert.equal(await ask(registryFetch({ tag: "other", labels: { [REVISION_LABEL]: tree } })), null, "a tag the registry does not have is pushed");
  assert.equal(await ask(registryFetch({ tag, status: 403 })), null, "a registry that refuses to say is the same as one that does not have it");
});
