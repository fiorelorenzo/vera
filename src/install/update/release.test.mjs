import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, isDigestRef, newestVersion, releaseDockerfile, releaseFromLabels, releaseLabels, updateRefusal, validateRelease, installationPulls, KINDS } from "./release.mjs";

const digest = (c) => `sha256:${c.repeat(64)}`;
const images = (c) => ({
  head: `ghcr.io/owner/librechat@${digest(c)}`,
  services: `ghcr.io/owner/vera-services@${digest(c)}`,
  browser: `ghcr.io/owner/vera-browser@${digest(c)}`,
});
const release = (version, c = "a", extra = {}) => ({ version, images: images(c), ...extra });

test("versions order as semver does, a pre-release before its release, and tags that are not versions are ignored", () => {
  assert.ok(compareVersions("1.4.0", "1.3.9") > 0);
  assert.ok(compareVersions("1.10.0", "1.9.0") > 0, "numbers, not text");
  assert.ok(compareVersions("1.4.0-rc.1", "1.4.0") < 0);
  assert.ok(compareVersions("1.4.0-rc.2", "1.4.0-rc.10") < 0, "a numeric pre-release part is a number");
  assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
  assert.equal(newestVersion(["latest", "1.2.0", "1.10.0", "1.9.3", "sha-abc", "1.10.0-rc.1"]), "1.10.0");
  assert.equal(newestVersion(["latest", "main"]), null);
});

test("a release names its images by digest: a tag where a digest belongs is refused", () => {
  assert.doesNotThrow(() => validateRelease(release("1.0.0")));
  const tagged = release("1.0.0");
  tagged.images.services = "ghcr.io/owner/vera-services:latest";
  assert.throws(() => validateRelease(tagged), /services image .* not pinned by digest/);
  assert.equal(isDigestRef(`127.0.0.1:5000/vera/vera-services@${digest("b")}`), true, "a registry with a port");
  assert.equal(isDigestRef(`vera-services:1.0.0@${digest("b")}`), true, "a tag kept for the reader beside the digest");
  assert.equal(isDigestRef(`x@sha256:${"b".repeat(63)}`), false);
});

test("an install may have no browser, and nothing else may be missing or unknown", () => {
  const noBrowser = release("1.0.0");
  delete noBrowser.images.browser;
  assert.deepEqual(Object.keys(validateRelease(noBrowser).images), ["head", "services"]);
  const noServices = release("1.0.0");
  delete noServices.images.services;
  assert.throws(() => validateRelease(noServices), /no services image/);
  assert.throws(() => validateRelease({ ...release("1.0.0"), images: { ...images("a"), extra: `x@${digest("a")}` } }), /unknown image kind "extra"/);
  assert.throws(() => validateRelease(release("latest")), /no valid version/);
});

test("a manifest made while the coding agents existed still parses with its worker image, which is not required of a release made now", () => {
  const old = release("1.0.0", "a", { images: { ...images("a"), worker: `ghcr.io/owner/vera-worker@${digest("a")}` } });
  assert.equal(validateRelease(old).images.worker, `ghcr.io/owner/vera-worker@${digest("a")}`);
  assert.equal(releaseFromLabels(releaseLabels(old)).images.worker, old.images.worker, "and it reads back from the labels of the manifest image");
  const tagged = { ...old, images: { ...old.images, worker: "ghcr.io/owner/vera-worker:latest" } };
  assert.throws(() => validateRelease(tagged), /worker image .* not pinned by digest/, "what it names is still held to a digest");
  const now = release("2.0.0");
  assert.equal("worker" in validateRelease(now).images, false, "the code reads a manifest with no worker label (the workflow still sets one, a placeholder, for installations that require it)");
  assert.equal(Object.keys(releaseLabels(now)).some((k) => k.endsWith(".worker")), false);
  assert.equal(releaseDockerfile(now).includes("worker"), false);
});

test("the labels a release is published as read back as the same release", () => {
  const original = release("1.2.3", "c", { from: "1.2.0", created: "2026-11-01T10:00:00Z" });
  assert.deepEqual(releaseFromLabels(releaseLabels(original)), original);
  assert.throws(() => releaseFromLabels({ "com.vera.release.version": "1.0.0" }), /no head image/);
});

test("the Dockerfile of the manifest image is labels on nothing, and refuses a value a Dockerfile would read as syntax", () => {
  const text = releaseDockerfile(release("1.0.0"));
  assert.match(text, /^FROM scratch\n/);
  assert.match(text, /LABEL com\.vera\.release\.services="ghcr\.io\/owner\/vera-services@sha256:a{64}"/);
  assert.match(text, /LABEL com\.vera\.release\.browser="/);
  assert.throws(() => releaseDockerfile(release("1.0.0", "a", { created: 'x"\nRUN id' })), /Dockerfile would read as syntax/);
});

test("the manifest image carries the repository it belongs to, which links the package to it, and still reads back as the same release", () => {
  const original = release("1.0.0");
  const text = releaseDockerfile(original, { source: "https://github.com/owner/repo" });
  assert.match(text, /^LABEL org\.opencontainers\.image\.source="https:\/\/github\.com\/owner\/repo"$/m);
  const labels = Object.fromEntries([...text.matchAll(/^LABEL (\S+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(releaseFromLabels(labels), validateRelease(original));
  assert.doesNotMatch(releaseDockerfile(original), /image\.source/);
  assert.throws(() => releaseDockerfile(original, { source: 'https://x"\nRUN id' }), /Dockerfile would read as syntax/);
});

test("an update goes forward only, and not past a release that removes what an earlier one added", () => {
  assert.equal(updateRefusal("1.0.0", validateRelease(release("1.1.0"))), null);
  assert.match(updateRefusal("1.1.0", validateRelease(release("1.1.0"))), /already runs 1\.1\.0/);
  assert.equal(updateRefusal("1.1.0", validateRelease(release("1.1.0")), { allowSame: true }), null);
  assert.match(updateRefusal("1.2.0", validateRelease(release("1.1.0"))), /rollback/);
  const contract = validateRelease(release("1.3.0", "a", { from: "1.2.0" }));
  assert.match(updateRefusal("1.1.0", contract), /update to 1\.2\.0 first/);
  assert.equal(updateRefusal("1.2.1", contract), null);
  assert.equal(updateRefusal(null, contract), null, "an install made before versions existed may update to anything");
});

test("a release carries the sandbox image and its Chrome variant by digest, and refuses either by tag", () => {
  const withSandbox = release("1.0.0", "a", {});
  withSandbox.images = { ...images("a"), sandbox: `ghcr.io/owner/vera-sandbox@${digest("d")}`, "sandbox-chrome": `ghcr.io/owner/vera-sandbox-chrome@${digest("e")}` };
  const back = releaseFromLabels(releaseLabels(withSandbox));
  assert.equal(back.images.sandbox, withSandbox.images.sandbox);
  assert.equal(back.images["sandbox-chrome"], withSandbox.images["sandbox-chrome"]);
  assert.match(releaseDockerfile(withSandbox), /LABEL com\.vera\.release\.sandbox-chrome="ghcr\.io\/owner\/vera-sandbox-chrome@sha256:e{64}"/);
  assert.throws(() => validateRelease({ ...withSandbox, images: { ...withSandbox.images, sandbox: "ghcr.io/owner/vera-sandbox:1.0.0" } }), /sandbox image .* not pinned by digest/);
});

test("an installation never pulls the run images, and the sandbox's Chrome variant only when asked", () => {
  assert.deepEqual(KINDS.filter((kind) => installationPulls(kind)), ["head", "services", "worker", "browser", "sandbox"]);
  assert.deepEqual(KINDS.filter((kind) => installationPulls(kind, { sandboxChrome: true })).at(-1), "sandbox-chrome");
});
