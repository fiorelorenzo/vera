import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("./crash.fixture.mjs", import.meta.url));
const life = (dir, env) => spawnSync(process.execPath, [FIXTURE, dir], { env: { ...process.env, ...env }, encoding: "utf8" });
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));

test("killed between any two steps, the card ends claimed once and done, with nothing lost and nothing posted twice", () => {
  let crashAt = 1;
  for (; ; crashAt += 1) {
    const dir = mkdtempSync(join(tmpdir(), "code-crash-"));
    try {
      const first = life(dir, { CRASH_AT: String(crashAt), NOW: "1000000" });
      const killed = first.signal === "SIGKILL";
      assert.ok(killed || first.status === 0, first.stderr);
      // The next life is later than the lease of the runner that died with the service.
      if (killed) {
        const second = life(dir, { NOW: "2000000" });
        assert.equal(second.status, 0, second.stderr);
      }
      const board = read(dir, "board.json");
      const tracker = read(dir, "tracker.json");
      const where = `killed at boundary ${crashAt}`;
      assert.deepEqual(tracker.applied.map((entry) => entry.body ?? entry.content.body), ["started", "reading", "finished"], where);
      assert.equal(tracker.duplicates, 0, where);
      assert.deepEqual(board.outbox, [], where);
      assert.deepEqual(Object.values(board.cards).map((card) => [card.state, card.claim]), [["done", undefined]], where);
      if (!killed) break;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.ok(crashAt > 20, `only ${crashAt} boundaries: the fixture stopped stepping`);
});
