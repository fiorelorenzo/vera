import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("./delivery-crash.fixture.mjs", import.meta.url));
const life = (dir, env) =>
  new Promise((resolve) => execFile(process.execPath, [FIXTURE, dir], { env: { ...process.env, ...env } }, (error, _stdout, stderr) => resolve({ signal: error?.signal, code: error?.code ?? 0, stderr })));
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));

test("killed between any two steps of a merge on top of a moved base, the card is merged once, or where the update was not written down, asked about again and not merged", async () => {
  let crashAt = 1;
  let asked = 0;
  for (; ; crashAt += 1) {
    const dir = mkdtempSync(join(tmpdir(), "code-delivery-crash-"));
    try {
      const first = await life(dir, { CRASH_AT: String(crashAt), NOW: String(Date.parse("2026-03-04T10:00:00Z")) });
      const killed = first.signal === "SIGKILL";
      assert.ok(killed || first.code === 0, first.stderr);
      // The next life is later than the lease of the runner that died with the service.
      if (killed) {
        const second = await life(dir, { NOW: String(Date.parse("2026-03-04T12:00:00Z")) });
        assert.equal(second.code, 0, second.stderr);
      }
      const where = `killed at boundary ${crashAt}`;
      const repo = read(dir, "github.json");
      const tracker = read(dir, "tracker.json");
      const [card] = Object.values(read(dir, "board.json").cards);
      const questions = read(dir, "asked.json");
      assert.equal(tracker.duplicates, 0, where);
      if (questions.length === 1) {
        assert.deepEqual([card.state, repo.merged.length], ["done", 1], where);
        assert.deepEqual(Object.keys(repo.commits[repo.refs["heads/main"]].files).sort(), ["a.txt", "b.txt"], where);
      } else {
        // The kill fell between GitHub's answer to the update and the record of it: the service does not take the commit for its own.
        asked += 1;
        assert.deepEqual([card.state, repo.merged.length, questions.sort()], ["delivering", 0, ["pending", "resolved"]], where);
      }
      if (!killed) break;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Only the boundaries around that one call lead there.
  assert.ok(asked >= 1 && asked <= 2, `asked again after ${asked} kills`);
  assert.ok(crashAt > 30, `only ${crashAt} boundaries: the fixture stopped stepping`);
});
