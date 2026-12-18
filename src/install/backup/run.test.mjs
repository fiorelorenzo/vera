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
