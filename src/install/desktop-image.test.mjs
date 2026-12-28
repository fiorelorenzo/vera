// What an `up` does about the desktop's image, which no compose service names: fetched with the installation's login when it is missing, and a failure that says why.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DESKTOP_IMAGE_FAILED, DESKTOP_IMAGE_NO_ROOM, fetchDesktopImage } from "./desktop-image.mjs";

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

function run(t, fake, { ref = REF, login = async () => ({ user: "puller", token: "example-token" }) } = {}) {
  const home = mkdtempSync(join(tmpdir(), "desktop-image-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return fetchDesktopImage({ tenantId: "t", ref }, () => {}, { exec: fake.exec, env: { HOME: home, VERA_REGISTRY: "registry.example.com/owner" }, clients: home, login });
}

test("a missing image is pulled with the installation's login, written for the pull and never sent to a login route", async (t) => {
  const fake = docker();
  await run(t, fake);
  assert.deepEqual(fake.seen.calls, [`image inspect ${REF}`, `pull --quiet ${REF}`]);
  assert.equal(Buffer.from(fake.seen.auth.auths["registry.example.com"].auth, "base64").toString(), "puller:example-token");
});

test("an image already here, no image, and a local tag ask no registry", async (t) => {
  const here = docker({ present: true });
  await run(t, here);
  assert.deepEqual(here.seen.calls, [`image inspect ${REF}`]);
  for (const ref of [null, "vera-desktop:latest"]) {
    const none = docker();
    await run(t, none, { ref });
    assert.deepEqual(none.seen.calls, []);
  }
});

test("a pull that fails says so with the registry's last line, and a full disk is told apart", async (t) => {
  await assert.rejects(run(t, docker({ error: "denied: access forbidden" })), (error) => error.message.startsWith(`${DESKTOP_IMAGE_FAILED} (denied: access forbidden)`) && !error.message.startsWith(DESKTOP_IMAGE_NO_ROOM));
  await assert.rejects(run(t, docker({ error: "write /var/lib/docker/tmp/x: no space left on device" })), (error) => error.message.startsWith(DESKTOP_IMAGE_NO_ROOM));
  await assert.rejects(run(t, docker(), { login: async () => { throw new Error("no instance role"); } }), /could not be downloaded \(no instance role\)/);
});
