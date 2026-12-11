import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry, parseChallenge, parseRegistry } from "./registry.mjs";
import { digest, fakeRegistry, releaseOf } from "./registry-fixture.mjs";

test("a registry prefix is a host and an optional path, never a URL", () => {
  assert.deepEqual(parseRegistry("ghcr.io/owner/"), { host: "ghcr.io", path: "owner" });
  assert.deepEqual(parseRegistry("127.0.0.1:5000"), { host: "127.0.0.1:5000", path: "" });
  assert.throws(() => parseRegistry("https://ghcr.io/owner"), /not a registry prefix/);
  assert.deepEqual(parseChallenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/r:pull"'), { scheme: "bearer", realm: "https://ghcr.io/token", service: "ghcr.io", scope: "repository:o/r:pull" });
});

test("it finds the newest release among the tags, over more than one page, and reads its images from the manifest alone", async () => {
  const reg = await fakeRegistry({ releases: [releaseOf("1.9.0", "1"), releaseOf("1.10.0", "2"), releaseOf("1.2.0", "3")] });
  try {
    const client = createRegistry({ registry: `127.0.0.1:${reg.port}/own` });
    assert.deepEqual((await client.versions()).sort(), ["1.10.0", "1.2.0", "1.9.0"]);
    const newest = await client.newest();
    assert.equal(newest.release.version, "1.10.0");
    assert.equal(newest.release.images.services, `r/assistant-services@${digest("2")}`);
    assert.match(newest.digest, /^sha256:9+$/);
  } finally {
    await reg.close();
  }
});

test("a private registry: the challenge is answered with the login, the token is reused, and a wrong login is named", async () => {
  const reg = await fakeRegistry({ releases: [releaseOf("1.0.0", "1")], auth: true });
  try {
    const good = createRegistry({ registry: `127.0.0.1:${reg.port}/own`, user: "puller", token: "secret" });
    assert.equal((await good.release("1.0.0")).release.version, "1.0.0");
    const tokenCalls = reg.seen.filter((s) => s.path === "/token").length;
    assert.equal(tokenCalls, 1, "one token for the three reads of one release");
    const bad = createRegistry({ registry: `127.0.0.1:${reg.port}/own`, user: "puller", token: "wrong" });
    await assert.rejects(bad.release("1.0.0"), (err) => err.code === "login" && /refused the login/.test(err.message));
    const none = createRegistry({ registry: `127.0.0.1:${reg.port}/own` });
    await assert.rejects(none.release("1.0.0"), (err) => err.code === "login" && /none is set/.test(err.message));
  } finally {
    await reg.close();
  }
});

test("a multi-platform tag is read through its first real platform, and a missing release says which", async () => {
  const reg = await fakeRegistry({ releases: [releaseOf("1.0.0", "1")], index: true });
  try {
    const client = createRegistry({ registry: `127.0.0.1:${reg.port}/own` });
    assert.equal((await client.release("1.0.0")).release.version, "1.0.0");
    await assert.rejects(client.release("2.0.0"), /there is no release 2\.0\.0 in 127\.0\.0\.1/);
    await assert.rejects(client.release("latest"), /not a release version/);
  } finally {
    await reg.close();
  }
});
