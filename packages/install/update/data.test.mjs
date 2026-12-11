import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { DATA_COMPONENTS, changedComponents, composeImages, copyVolumeArgs, imageLabel, rollbackRefusal, snapshotVolume } from "./data.mjs";

const compose = (openwa, hindsight) => `services:\n  api:\n    image: x\n${openwa ? `  openwa:\n    image: ghcr.io/o/openwa:${openwa}@sha256:${"a".repeat(64)}\n` : ""}${hindsight ? `  hindsight:\n    image: ghcr.io/v/hindsight:${hindsight}\n` : ""}`;

test("the components are what compose.yml says: the container's name and the volume's mount", () => {
  const file = parse(readFileSync(new URL("../../../deploy/compose/compose.yml", import.meta.url), "utf8"));
  for (const c of DATA_COMPONENTS) {
    const service = file.services[c.service];
    assert.equal(service.container_name, c.container, c.service);
    assert.ok(service.volumes.some((v) => typeof v === "string" && v.endsWith(`:${c.mount}`) && !v.startsWith("/")), `${c.service} keeps its data in a named volume at ${c.mount}`);
  }
});

test("only a service both releases run, on another image each, is one whose data may have been migrated", () => {
  assert.deepEqual(changedComponents(compose("0.23.7", "0.9.2"), compose("0.34.0", "0.9.2")).map((c) => [c.service, imageLabel(c.from), imageLabel(c.to)]), [["openwa", "openwa:0.23.7", "openwa:0.34.0"]]);
  assert.deepEqual(changedComponents(compose("0.34.0", "1.2.1"), compose("0.34.0", "1.2.1")), []);
  assert.deepEqual(changedComponents(compose(null, "0.9.2"), compose("0.34.0", "1.2.1")).map((c) => c.service), ["hindsight"], "a service the older release has none of keeps no data an older image would read");
  assert.deepEqual(changedComponents(null, compose("0.34.0", "1.2.1")), [], "no earlier compose file, nothing to compare");
  assert.deepEqual(composeImages("services: [not a map"), {});
});

test("a rollback across a moved component is refused by naming the release it leaves, and one that moves none is not", () => {
  const why = rollbackRefusal(compose("0.34.0", "1.2.1"), compose("0.23.7", "0.9.2"), { leaving: "0.1.0-rc.30" });
  assert.match(why, /cannot go back past release 0\.1\.0-rc\.30/);
  assert.match(why, /openwa openwa:0\.23\.7 to openwa:0\.34\.0, hindsight hindsight:0\.9\.2 to hindsight:1\.2\.1/);
  assert.match(why, /Nothing was changed/);
  assert.equal(rollbackRefusal(compose("0.34.0", "1.2.1"), compose("0.34.0", "1.2.1"), { leaving: "0.1.0-rc.31" }), null);
  assert.match(rollbackRefusal(compose("0.34.0", null), compose("0.23.7", null), { leaving: null }), /go back past the release that runs now/);
});

test("the copy of a volume mounts the source read-only and the copy for writing, as root with nothing but the capabilities cp -a needs", () => {
  const args = copyVolumeArgs("v", snapshotVolume("v"), "img");
  assert.ok(args.includes("v:/from:ro") && args.includes("v.pre-update:/to"));
  assert.deepEqual(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2), ["--network", "none"]);
  assert.ok(args.join(" ").includes("--cap-drop ALL"));
  assert.equal(args.at(-1), "find /to -mindepth 1 -delete && cp -a /from/. /to/");
});
