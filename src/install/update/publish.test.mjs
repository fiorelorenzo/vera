import { test } from "node:test";
import assert from "node:assert/strict";
import { digestOfPush, publishRelease } from "./publish.mjs";
import { releaseFromLabels } from "./release.mjs";

const hex = (c) => c.repeat(64);

/** A docker that pushes whatever it is given and answers each push with a digest of its own, recording what it was asked. */
function fakeDocker({ failPush = null } = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    exec: async (cmd, args, opts) => {
      calls.push({ args, input: opts?.input });
      if (args[0] === "push") {
        if (failPush && args[1].includes(failPush)) return { code: 1, stdout: "", stderr: "denied: requested access to the resource is denied" };
        n += 1;
        return { code: 0, stdout: `The push refers to repository [${args[1]}]\n${args[1].split(":").pop()}: digest: sha256:${String(n).repeat(64).slice(0, 64)} size: 1234\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

test("the digest a release names is the one the registry answered to the push", () => {
  assert.equal(digestOfPush(`1.0.0: digest: sha256:${hex("a")} size: 942`), `sha256:${hex("a")}`);
  assert.throws(() => digestOfPush("pushed"), /no digest/);
});

test("every image is pushed and pinned by what the registry answered, and the manifest is pushed last", async () => {
  const docker = fakeDocker();
  const { release, digest, ref } = await publishRelease({ registry: "ghcr.io/owner/", version: "1.2.0", images: { head: "librechat:local", services: "vera-services:dev", worker: "vera-worker:dev", browser: "vera-browser:dev" }, exec: docker.exec, now: () => new Date("2026-11-01T10:00:00Z") });
  const pushes = docker.calls.filter((c) => c.args[0] === "push").map((c) => c.args[1]);
  assert.deepEqual(pushes, ["ghcr.io/owner/librechat:1.2.0", "ghcr.io/owner/vera-services:1.2.0", "ghcr.io/owner/vera-worker:1.2.0", "ghcr.io/owner/vera-browser:1.2.0", "ghcr.io/owner/vera-release:1.2.0"]);
  assert.equal(ref, "ghcr.io/owner/vera-release:1.2.0");
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(release.images.services, `ghcr.io/owner/vera-services@sha256:${hex("2")}`);
  assert.equal(release.created, "2026-11-01T10:00:00.000Z");
  // The manifest image is built from the labels of exactly this release.
  const build = docker.calls.find((c) => c.args[0] === "build");
  assert.match(build.input, /^FROM scratch\n/);
  const labels = Object.fromEntries([...build.input.matchAll(/^LABEL (\S+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(releaseFromLabels(labels), release);
});

test("a source given to the release is on the manifest image, and none is added without one", async () => {
  const withSource = fakeDocker();
  await publishRelease({ registry: "ghcr.io/owner", version: "1.2.0", source: "https://github.com/owner/repo", images: { head: "h:dev", services: "s:dev", worker: "w:dev" }, exec: withSource.exec });
  assert.match(withSource.calls.find((c) => c.args[0] === "build").input, /^LABEL org\.opencontainers\.image\.source="https:\/\/github\.com\/owner\/repo"$/m);
  const without = fakeDocker();
  await publishRelease({ registry: "ghcr.io/owner", version: "1.2.0", images: { head: "h:dev", services: "s:dev", worker: "w:dev" }, exec: without.exec });
  assert.doesNotMatch(without.calls.find((c) => c.args[0] === "build").input, /image\.source/);
});

test("an image already pinned by digest is kept and not pushed again, and the browser is optional", async () => {
  const docker = fakeDocker();
  const head = `ghcr.io/owner/librechat@sha256:${hex("f")}`;
  const { release } = await publishRelease({ registry: "ghcr.io/owner", version: "1.2.1", images: { head, services: "s:dev", worker: "w:dev" }, exec: docker.exec });
  assert.equal(release.images.head, head);
  assert.equal(release.images.browser, undefined);
  assert.equal(docker.calls.filter((c) => c.args[0] === "push").length, 3, "services, worker and the manifest");
});

test("a push that is refused stops the release before its manifest exists, so a release is never half published", async () => {
  const docker = fakeDocker({ failPush: "vera-worker" });
  await assert.rejects(publishRelease({ registry: "ghcr.io/owner", version: "1.2.2", images: { head: "h:dev", services: "s:dev", worker: "w:dev" }, exec: docker.exec }), /pushing ghcr\.io\/owner\/vera-worker:1\.2\.2 failed.*denied/);
  assert.equal(docker.calls.some((c) => c.args[0] === "build"), false);
  assert.equal(docker.calls.some((c) => c.args[1]?.includes?.("vera-release")), false);
});

test("what is not a release is refused before anything is pushed", async () => {
  const docker = fakeDocker();
  await assert.rejects(publishRelease({ registry: "ghcr.io/owner", version: "latest", images: {}, exec: docker.exec }), /not a release version/);
  await assert.rejects(publishRelease({ registry: "ghcr.io/owner", version: "1.0.0", images: { head: "h", services: "s" }, exec: docker.exec }), /no worker image to publish/);
  assert.equal(docker.calls.length, 0, "not even the images that were given");
});

test("the sandbox images are pushed under their own repositories and recorded in the release", async () => {
  const docker = fakeDocker();
  const { release } = await publishRelease({ registry: "ghcr.io/owner", version: "1.2.0", images: { head: "h:l", services: "s:l", worker: "w:l", sandbox: "sb:l", "sandbox-chrome": "sc:l" }, exec: docker.exec });
  assert.match(release.images.sandbox, /^ghcr\.io\/owner\/vera-sandbox@sha256:/);
  assert.match(release.images["sandbox-chrome"], /^ghcr\.io\/owner\/vera-sandbox-chrome@sha256:/);
});
