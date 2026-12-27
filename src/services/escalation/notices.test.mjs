import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateBroker } from "./gate-store.mjs";
import { deliverNotices, leaveNotice } from "./notices.mjs";

test("a notice is pushed to its person once, tried again while no device takes it, and dropped after a day", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = 1000;
  const now = () => at;
  const told = [];
  let taken = 0;
  const push = async (notice) => (told.push([notice.userId, notice.text]), { sent: taken });
  leaveNotice(dir, { userId: "u1", text: "filed" }, now);
  await deliverNotices(dir, push, now);
  taken = 1;
  await deliverNotices(dir, push, now);
  await deliverNotices(dir, push, now);
  assert.deepEqual(told, [["u1", "filed"], ["u1", "filed"]]);

  taken = 0;
  leaveNotice(dir, { userId: "u1", text: "old" }, now);
  at += 25 * 3600_000;
  await deliverNotices(dir, push, now);
  await deliverNotices(dir, push, now);
  assert.equal(told.length, 3);
  assert.deepEqual((await createGateBroker({ dir: () => dir }).list({})).gates, [], "a notice is no question");
});
