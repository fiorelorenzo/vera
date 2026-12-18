import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { writeBackup } from "./run.mjs";

const step = (kind, key, text) => ({ meta: { kind, key, ...(kind === "volume" ? { volume: `vol-${key.replace(":", "-")}` } : {}) }, open: async function* () { yield Buffer.from(text); } });
const sink = () => new Writable({ write: (_c, _e, cb) => cb() });
const secret = { passphrase: "a long enough passphrase" };

test("the steps are read in order, each under its own name, and nothing is stopped or started", async () => {
  const seen = [];
  const result = await writeBackup({
    about: { tenantId: "t" },
    steps: [step("mongo", "head", "db"), step("volume", "browser:a", "profile"), step("postgres", "hindsight", "memory")],
    sink: sink(),
    secret,
    phase: (p) => seen.push(p),
  });
  assert.deepEqual(seen, ["mongo:head", "volume:browser:a", "postgres:hindsight", "closing"]);
  assert.deepEqual(result.sizes.map((s) => `${s.kind}:${s.key}:${s.bytes}`), ["mongo:head:2", "volume:browser:a:7", "postgres:hindsight:6"]);
  assert.deepEqual(result.manifest.entries.map((e) => `${e.kind}:${e.key}`), ["mongo:head", "volume:browser:a", "postgres:hindsight"]);
});

test("a step that fails ends the backup with its error, and the later steps are never opened", async () => {
  let opened = false;
  const failing = { meta: { kind: "postgres", key: "hindsight" }, open: async function* () { yield Buffer.from("part"); throw new Error("dumping Hindsight's database failed (exit 1)"); } };
  const later = { meta: { kind: "volume", key: "later", volume: "v" }, open: () => { opened = true; return (async function* () {})(); } };
  await assert.rejects(writeBackup({ about: { tenantId: "t" }, steps: [failing, later], sink: sink(), secret }), /dumping Hindsight's database failed/);
  assert.equal(opened, false);
});

test("what a step says while it is read that its copy is not a snapshot is logged as a warning and handed back, and the backup still completes", async () => {
  const noisy = { meta: { kind: "volume", key: "compose:openwa-data", volume: "vera_openwa-data" }, open: async function* (report) { yield Buffer.from("x"); report("files of the volume vera_openwa-data changed while they were read"); } };
  const logged = [];
  const result = await writeBackup({ about: { tenantId: "t" }, steps: [noisy, step("mongo", "head", "y")], sink: sink(), secret, log: (l) => logged.push(l) });
  assert.deepEqual(result.warnings, [{ entry: "volume:compose:openwa-data", text: "files of the volume vera_openwa-data changed while they were read" }]);
  assert.ok(logged.includes("warning: volume:compose:openwa-data: files of the volume vera_openwa-data changed while they were read"));
  assert.equal(result.manifest.entries.length, 2);
});
