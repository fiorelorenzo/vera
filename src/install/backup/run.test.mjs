import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { writeBackup } from "./run.mjs";

const step = (key) => ({ meta: { kind: "volume", key, volume: `vol-${key}` }, open: async function* () { yield Buffer.from("data"); } });

test("a browser group is stopped for the copy and left stopped, a head group is started again", async () => {
  const running = new Set(["head", "browser-a"]);
  const started = [];
  const docker = {
    isRunning: async (n) => running.has(n),
    stop: async (names) => names.forEach((n) => running.delete(n)),
    start: async (names) => names.forEach((n) => (started.push(n), running.add(n))),
  };
  const groups = [
    { quiesce: ["head"], steps: [step("h")] },
    { quiesce: ["browser-a"], steps: [step("b")], leaveStopped: true },
  ];
  await writeBackup({ about: { tenantId: "t" }, groups, sink: new Writable({ write: (_c, _e, cb) => cb() }), secret: { passphrase: "a long enough passphrase" }, docker });
  assert.deepEqual(started, ["head"], "only the head is started again");
  assert.equal(running.has("browser-a"), false, "the browser is left to the broker");
});
