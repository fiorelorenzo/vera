// Agents of one's own are on only where the release a rollback goes back to skips their schedules (`way-back.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updatePaths } from "./state.mjs";
import { KEPT_RECORD, rollbackHoldsOwnAgents } from "./way-back.mjs";

function installation() {
  const state = mkdtempSync(join(tmpdir(), "way-back-"));
  const p = updatePaths(state);
  const record = (dir, content) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "release.json"), typeof content === "string" ? content : JSON.stringify(content));
  };
  return { state, p, record, done: () => rmSync(state, { recursive: true, force: true }) };
}

const CASES = [
  ["a new installation", undefined, null],
  ["a rollback to the release before the fix", { version: "1.0.0-rc.109" }, { version: "1.0.0-rc.109" }],
  ["a rollback to the first release with it", { version: "1.0.0-rc.110" }, null],
  ["a rollback to a later one", { version: "1.0.0" }, null],
  ["a record with no version", { version: null }, { version: null }],
  ["a record that does not read", "{ half", { version: null }],
];

for (const [what, content, held] of CASES) {
  test(`${what}: ${held ? "off" : "on"}`, () => {
    const i = installation();
    try {
      if (content !== undefined) i.record(i.p.previousDir, content);
      assert.deepEqual(rollbackHoldsOwnAgents(i.state, {}), held);
    } finally {
      i.done();
    }
  });
}

test("while a failed update or rollback is undone, the record previous/ returns to decides, not the release being put back", () => {
  const i = installation();
  try {
    i.record(i.p.previousDir, { version: "1.0.0-rc.112", images: { services: "svc@112" } });
    i.record(i.p.earlier, { version: "1.0.0-rc.109" });
    const env = { VERA_SERVICES_IMAGE: "svc@112" };
    assert.equal(rollbackHoldsOwnAgents(i.state, env), null, "a plain render judges previous/");
    assert.deepEqual(rollbackHoldsOwnAgents(i.state, { ...env, [KEPT_RECORD]: join(i.p.earlier, "release.json") }), { version: "1.0.0-rc.109" }, "an update's undo");
    assert.equal(rollbackHoldsOwnAgents(i.state, { [KEPT_RECORD]: join(i.state, "nothing", "release.json") }), null, "an undo with no earlier update leaves nothing to go back to");
    i.record(i.p.rollbackSource, { version: "1.0.0-rc.108" });
    assert.deepEqual(rollbackHoldsOwnAgents(i.state, env), { version: "1.0.0-rc.108" }, "a rollback's undo, run by the older updater");
    assert.equal(rollbackHoldsOwnAgents(i.state, { VERA_SERVICES_IMAGE: "svc@108" }), null, "the rollback itself renders the older release, and previous/ is the newer");
  } finally {
    i.done();
  }
});
