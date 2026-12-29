import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorRelease } from "./mirror.mjs";
import { releaseLabels } from "./release.mjs";

const digest = (c) => `sha256:${c.repeat(64)}`;
const RELEASE = { version: "1.4.0", images: { head: `ghcr.io/owner/librechat@${digest("a")}`, services: `ghcr.io/owner/vera-services@${digest("b")}` }, created: "2026-12-01T00:00:00.000Z" };

// `refusals` is how many readings of each copy's tag answer `refusal` before the registry gives the digest.
function docker({ copied = null, refusals = 0, refusal = "not found" } = {}) {
  const calls = [];
  const readings = {};
  const byTag = {};
  return {
    calls,
    built: () => calls.find((c) => c.args[0] === "build").input,
    async exec(_cmd, args, opts = {}) {
      calls.push({ args, input: opts.input });
      if (args[0] === "image") return { code: 0, stdout: JSON.stringify(releaseLabels(RELEASE)), stderr: "" };
      if (args[2] === "create") byTag[args[args.indexOf("-t") + 1]] = args.at(-1).split("@")[1];
      if (args[2] === "inspect") {
        const tag = args.at(-1);
        readings[tag] = (readings[tag] ?? 0) + 1;
        if (readings[tag] <= refusals) return { code: 1, stdout: "", stderr: `ERROR: ${tag}: ${refusal}\n` };
        return { code: 0, stdout: `${copied ?? byTag[tag]}\n`, stderr: "" };
      }
      if (args[0] === "push") return { code: 0, stdout: `x: digest: ${digest("f")} size: 1`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

test("a mirrored release names the same digests at the client's registry", async () => {
  const d = docker();
  const { release } = await mirrorRelease({ from: "ghcr.io/owner", to: "r.example/client/", version: "1.4.0", exec: d.exec });
  assert.deepEqual(release.images, { head: `r.example/client/librechat@${digest("a")}`, services: `r.example/client/vera-services@${digest("b")}` });
  assert.match(d.built(), new RegExp(`com.vera.release.head="r.example/client/librechat@${digest("a")}"`));
  assert.equal(release.created, RELEASE.created);
  assert.ok(d.calls.some((c) => c.args.join(" ") === `buildx imagetools create --prefer-index=false -t r.example/client/vera-services:1.4.0 ghcr.io/owner/vera-services@${digest("b")}`));
});

const mirror = (d, pauses = []) => mirrorRelease({ from: "ghcr.io/owner", to: "r.example/client", version: "1.4.0", exec: d.exec, sleep: async (ms) => pauses.push(ms) });
const published = (d) => d.calls.some((c) => c.args[0] === "build" || c.args[0] === "push");
const readingsOf = (d) => d.calls.filter((c) => c.args[2] === "inspect").length;

test("a tag not found right after its copy is read again until the registry gives it", async () => {
  const d = docker({ refusals: 2 });
  const pauses = [];
  const { release } = await mirror(d, pauses);
  assert.equal(release.images.services, `r.example/client/vera-services@${digest("b")}`);
  assert.deepEqual(pauses, [1000, 2000, 1000, 2000]);
});

test("a tag that stays not found fails after half a minute of pauses and publishes nothing", async () => {
  const d = docker({ refusals: Infinity });
  const pauses = [];
  await assert.rejects(mirror(d, pauses), /reading back r\.example\/client\/librechat:1\.4\.0 failed: .*not found/);
  assert.equal(pauses.reduce((a, b) => a + b, 0), 31_000);
  assert.equal(readingsOf(d), pauses.length + 1);
  assert.ok(!published(d));
});

test("a reading refused for another reason is not repeated", async () => {
  const d = docker({ refusals: Infinity, refusal: "403 Forbidden" });
  await assert.rejects(mirror(d), /403 Forbidden/);
  assert.equal(readingsOf(d), 1);
  assert.ok(!published(d));
});

test("a copy with another digest publishes nothing", async () => {
  const d = docker({ copied: digest("e") });
  await assert.rejects(mirrorRelease({ from: "ghcr.io/owner", to: "r.example/client", version: "1.4.0", exec: d.exec }), /not the release's/);
  assert.ok(!published(d));
});
