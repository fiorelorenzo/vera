// What an `up` does about the desktop's image, which no compose service names: fetched with the installation's login when it is missing, and a failure that says why.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { completeReleaseRecord, desktopImageProblem, fetchDesktopImage } from "./desktop-image.mjs";
import { desktopImageLines } from "./render-compose.mjs";
import { updatePaths } from "./update/state.mjs";

const REF = `registry.example.com/owner/vera-desktop@sha256:${"a".repeat(64)}`;

/** A `docker` that has the image or not, and pulls it or fails with `error`; `calls` is what it was asked, `auth` the login file a pull found. */
function docker({ present = false, error = null } = {}) {
  const seen = { calls: [], auth: null };
  const exec = async (cmd, args, { env } = {}) => {
    seen.calls.push(args.join(" "));
    if (args[0] === "image") return { code: present ? 0 : 1, stdout: "", stderr: "No such image" };
    if (env?.DOCKER_CONFIG) seen.auth = JSON.parse(readFileSync(join(env.DOCKER_CONFIG, "config.json"), "utf8"));
    return error ? { code: 1, stdout: "", stderr: `Pulling\n${error}\n` } : { code: 0, stdout: "", stderr: "" };
  };
  return { exec, seen };
}

function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), "desktop-image-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function run(t, fake, { ref = REF, on = true, home = scratch(t), login = async () => ({ user: "puller", token: "example-token" }) } = {}) {
  await fetchDesktopImage({ tenantId: "t", outDir: home, on, ref }, () => {}, { exec: fake.exec, env: { HOME: home, VERA_REGISTRY: "registry.example.com/owner" }, clients: home, login });
  return desktopImageProblem(home);
}

test("a missing image is pulled with the installation's login, written for the pull and never sent to a login route", async (t) => {
  const fake = docker();
  assert.equal(await run(t, fake), null);
  assert.deepEqual(fake.seen.calls, [`image inspect ${REF}`, `pull --quiet ${REF}`]);
  assert.equal(Buffer.from(fake.seen.auth.auths["registry.example.com"].auth, "base64").toString(), "puller:example-token");
});

test("an image already here and a local tag ask no registry; desktops off ask nothing", async (t) => {
  const here = docker({ present: true });
  await run(t, here);
  assert.deepEqual(here.seen.calls, [`image inspect ${REF}`]);
  for (const options of [{ ref: "vera-desktop:latest" }, { on: false }]) {
    const none = docker();
    assert.equal(await run(t, none, options), null);
    assert.deepEqual(none.seen.calls, []);
  }
});

test("a failure throws nothing and is kept with why until an up finds the image", async (t) => {
  const home = scratch(t);
  assert.deepEqual((await run(t, docker({ error: "denied: access forbidden" }), { home })).reason, "download");
  assert.match(desktopImageProblem(home).why, /denied: access forbidden/);
  assert.equal((await run(t, docker({ error: "write /var/lib/docker/tmp/x: no space left on device" }), { home })).reason, "room");
  assert.equal((await run(t, docker(), { home, login: async () => { throw new Error("no instance role"); } })).reason, "download");
  assert.equal((await run(t, docker(), { home, ref: null })).reason, "none");
  assert.equal(await run(t, docker({ present: true }), { home }), null);
});

test("an image the Settings guard does not let be looked at is left to the host, and nothing is pulled", async (t) => {
  const calls = [];
  const exec = async (cmd, args) => (calls.push(args[0]), { code: 1, stdout: "", stderr: 'Error response from daemon: docker-guard: image "x" is not one this install runs' });
  assert.equal((await run(t, { exec })).reason, "host");
  assert.deepEqual(calls, ["image"]);
});

test("a record written by the previous release's updater gets the desktop image from its own manifest, and the render then names it", async (t) => {
  const home = scratch(t);
  const file = updatePaths(home).release;
  const services = `registry.example.com/owner/vera-services@sha256:${"b".repeat(64)}`;
  const record = { version: "1.4.0", images: { head: `registry.example.com/owner/librechat@sha256:${"c".repeat(64)}`, services } };
  mkdirSync(updatePaths(home).dir, { recursive: true });
  writeFileSync(file, JSON.stringify(record));
  const asked = [];
  const registry = (published) => ({ release: async (version) => (asked.push(version), { release: { version, images: { services: published, desktop: REF } } }) });
  const complete = (published) => completeReleaseRecord({ tenantId: "t", outDir: home }, () => {}, { env: { HOME: home }, clients: home, registry: registry(published) });

  await complete(`registry.example.com/owner/vera-services@sha256:${"d".repeat(64)}`);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).images.desktop, undefined, "a tag that moved names no image of this installation");

  await complete(services);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).images, { ...record.images, desktop: REF });
  assert.deepEqual(desktopImageLines({ features: { desktop: true } }, { env: { HOME: home }, outDir: home }), [`VERA_DESKTOP_RELEASE_IMAGE=${REF}`, `VERA_DESKTOP_IMAGE=${REF}`]);
  await complete(services);
  assert.deepEqual(asked, ["1.4.0", "1.4.0"]);
});
