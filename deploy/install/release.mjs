#!/usr/bin/env node
// publishes a release of Vera (docs/self-host/install.md, "Installing a published release").
//
//   node deploy/install/release.mjs publish --registry <prefix> --version <1.4.0> --services <image> [--worker <image>] --head <image> [--browser <image>] [--sandbox <image>] [--sandbox-chrome <image>] [--desktop <image>] [--runner <image>] [--runner-chrome <image>] [--from <version>] [--source <repository url>]
//
// Each image is pushed under `<prefix>/<name>:<version>`, its digest is read from the registry's own answer, and `<prefix>/vera-release:<version>`, a manifest of labels built
// from nothing, is pushed last. An image already given as `<name>@sha256:<digest>` is not pushed again. `--from` is the oldest release that may update straight to this one, for a
// release that removes what an earlier one added (docs/operate/running.md, "Migrations only add"). `--source` is the repository the images belong to (`https://github.com/<owner>/<repo>`): the release image carries it as `org.opencontainers.image.source`, which links a GHCR package to the repository. Needs `docker` logged in to the registry with a token that may write packages.
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { mirrorRelease } from "../../src/install/update/mirror.mjs";
import { publishRelease } from "../../src/install/update/publish.mjs";

function exec(cmd, args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { to: { type: "string" }, registry: { type: "string", default: process.env.VERA_REGISTRY }, version: { type: "string" }, head: { type: "string" }, services: { type: "string" }, worker: { type: "string" }, browser: { type: "string" }, sandbox: { type: "string" }, "sandbox-chrome": { type: "string" }, desktop: { type: "string" }, runner: { type: "string" }, "runner-chrome": { type: "string" }, from: { type: "string" }, source: { type: "string" } },
});
if (positionals[0] === "mirror" && values.version && values.registry && values.to) {
  try {
    const { digest, ref } = await mirrorRelease({ from: values.registry, to: values.to, version: values.version, exec, log: (l) => console.log(l) });
    console.log(`mirrored ${ref}@${digest}`);
    process.exit(0);
  } catch (err) {
    console.error(`release: ${err.message}`);
    process.exit(1);
  }
}
if (positionals[0] !== "publish" || !values.version || !values.registry) {
  console.error("usage: node deploy/install/release.mjs publish --registry <prefix> --version <1.4.0> --head <image> --services <image> [--browser <image>] [--sandbox <image>] [--sandbox-chrome <image>] [--desktop <image>] [--runner <image>] [--runner-chrome <image>] [--from <version>] [--source <repository url>]");
  console.error("       node deploy/install/release.mjs mirror --registry <from prefix> --to <prefix> --version <1.4.0>   (copy a release, digests kept: docs/self-host/install.md)");
  process.exit(2);
}
try {
  const { release, digest, ref } = await publishRelease({ registry: values.registry, version: values.version, from: values.from, source: values.source, images: { head: values.head, services: values.services, worker: values.worker, browser: values.browser, sandbox: values.sandbox, "sandbox-chrome": values["sandbox-chrome"], desktop: values.desktop, runner: values.runner, "runner-chrome": values["runner-chrome"] }, exec, log: (l) => console.log(l) });
  console.log(`published ${ref}@${digest}`);
  for (const [kind, image] of Object.entries(release.images)) console.log(`  ${kind.padEnd(14)} ${image}`);
} catch (err) {
  console.error(`release: ${err.message}`);
  process.exit(1);
}
