import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorRelease } from "./mirror.mjs";
import { releaseLabels } from "./release.mjs";

const digest = (c) => `sha256:${c.repeat(64)}`;
const RELEASE = { version: "1.4.0", images: { head: `ghcr.io/owner/librechat@${digest("a")}`, services: `ghcr.io/owner/vera-services@${digest("b")}` }, created: "2026-12-01T00:00:00.000Z" };

function docker({ copied = null } = {}) {
  const calls = [];
  const byTag = {};
  return {
    calls,
    built: () => calls.find((c) => c.args[0] === "build").input,
    async exec(_cmd, args, opts = {}) {
      calls.push({ args, input: opts.input });
      if (args[0] === "image") return { code: 0, stdout: JSON.stringify(releaseLabels(RELEASE)), stderr: "" };
      if (args[2] === "create") byTag[args[args.indexOf("-t") + 1]] = args.at(-1).split("@")[1];
      if (args[2] === "inspect") return { code: 0, stdout: `${copied ?? byTag[args.at(-1)]}\n`, stderr: "" };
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

test("a copy with another digest publishes nothing", async () => {
  const d = docker({ copied: digest("e") });
  await assert.rejects(mirrorRelease({ from: "ghcr.io/owner", to: "r.example/client", version: "1.4.0", exec: d.exec }), /not the release's/);
  assert.ok(!d.calls.some((c) => c.args[0] === "build" || c.args[0] === "push"));
});
