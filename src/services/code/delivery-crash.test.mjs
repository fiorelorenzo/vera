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

test("killed between any two steps of a merge on top of a moved base, the card is asked about once and merged once", async () => {
  let crashAt = 1;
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
      const { repo } = { repo: read(dir, "github.json") };
      const tracker = read(dir, "tracker.json");
      assert.deepEqual(Object.values(read(dir, "board.json").cards).map((card) => card.state), ["done"], where);
      assert.equal(repo.merged.length, 1, where);
      assert.deepEqual(Object.keys(repo.commits[repo.refs["heads/main"]].files).sort(), ["a.txt", "b.txt", "c.txt"], where);
      assert.deepEqual(Object.keys(repo.refs).filter((ref) => ref.includes("vera-check")), [], where);
      assert.equal(read(dir, "asked.json"), 1, where);
      assert.equal(tracker.duplicates, 0, where);
      if (!killed) break;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.ok(crashAt > 30, `only ${crashAt} boundaries: the fixture stopped stepping`);
});
