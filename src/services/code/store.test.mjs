import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a write the disk cannot hold throws and leaves the previous state whole", { skip: process.platform !== "linux" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "code-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "board.json");
  // A file size limit of one block stands in for a full disk: the write of a larger state stops short.
  const script = `
    import { createStore } from ${JSON.stringify(new URL("./store.mjs", import.meta.url).href)};
    process.on("SIGXFSZ", () => {});
    const store = createStore(${JSON.stringify(file)});
    store.update((state) => (state.cards.kept = 1));
    try {
      store.update((state) => (state.cards.big = "x".repeat(100_000)));
      process.exit(2);
    } catch {
      process.exit(Object.hasOwn(store.state.cards, "big") ? 3 : 0);
    }`;
  const run = spawnSync("bash", ["-c", 'ulimit -f 4; exec "$0" --input-type=module -e "$1"', process.execPath, script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).cards, { kept: 1 });
});
