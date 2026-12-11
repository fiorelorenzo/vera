// The one lock every command that reads and writes the manifest takes (connect, sync, install, disconnect): a second command waits or says
// it is busy, a stale lock (an old time, a process that is gone) is taken over, and when several processes find the same stale lock exactly one
// of them gets it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUSY, connect, disconnect, main, makeContext, sync, withLock } from "./vera.mjs";
import { TICKET, fakeRelay, makeRun, tempHome } from "./testkit.mjs";

function realContext(t, extra = {}) {
  const ctx = makeContext({ home: t.home, env: { PATH: t.bin }, run: makeRun(), out: () => {}, ...extra });
  ctx.lines = [];
  return ctx;
}
const lockPath = (ctx) => join(ctx.paths.clientHome, "lock");
function plant(ctx, content) {
  mkdirSync(ctx.paths.clientHome, { recursive: true });
  writeFileSync(lockPath(ctx), content);
}

test("a fresh lock held by a live process makes a command wait, or say it is busy", async () => {
  const t = tempHome();
  try {
    const ctx = realContext(t);
    plant(ctx, `${process.pid} ${Date.now()}`);
    assert.equal(await withLock(ctx, async () => "ran", { waitMs: 0 }), BUSY);
    setTimeout(() => writeFileSync(lockPath(ctx), `${process.pid} 0`), 150);
    assert.equal(await withLock(ctx, async () => "ran", { waitMs: 3000 }), "ran");
    assert.ok(!existsSync(lockPath(ctx)), "released");
  } finally {
    t.cleanup();
  }
});

test("a lock with an old time, or one whose process is gone, is taken over", async () => {
  const t = tempHome();
  try {
    const ctx = realContext(t);
    plant(ctx, `${process.pid} ${Date.now() - 10 * 60 * 1000}`);
    assert.equal(await withLock(ctx, async () => "old", { waitMs: 0 }), "old");
    plant(ctx, `2147483646 ${Date.now()}`);
    assert.equal(await withLock(ctx, async () => "gone", { waitMs: 0 }), "gone");
    plant(ctx, "garbage");
    assert.equal(await withLock(ctx, async () => "unreadable", { waitMs: 0 }), BUSY, "a lock nobody can read is not taken until its file is old");
  } finally {
    t.cleanup();
  }
});

test("processes that find the same stale lock together: exactly one holds it at a time, and all of them run", async () => {
  const t = tempHome();
  try {
    const ctx = realContext(t);
    plant(ctx, `2147483646 ${Date.now() - 10 * 60 * 1000}`);
    let inside = 0;
    let most = 0;
    let ran = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withLock(ctx, async () => {
          inside += 1;
          most = Math.max(most, inside);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inside -= 1;
          ran += 1;
        }, { waitMs: 20000 }),
      ),
    );
    assert.equal(most, 1);
    assert.equal(ran, 12);
    assert.ok(!existsSync(lockPath(ctx)));
  } finally {
    t.cleanup();
  }
});

test("connect, install and disconnect each take the lock, and say so when another command holds it", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  try {
    const ctx = realContext(t, { sleep: async () => {} });
    ctx.lockWaitMs = 100;
    plant(ctx, `${process.pid} ${Date.now()}`);
    await assert.rejects(connect(ctx, { origin: relay.origin, ticket: TICKET }), /Another vera command is running/);
    assert.equal(relay.state.requests.length, 0, "nothing was asked of Vera");
    assert.equal(await main(["install"], ctx), 1);
    await assert.rejects(disconnect(ctx, { local: true }), /Another vera command is running/);
    assert.deepEqual(await sync(ctx, { quiet: true }), { changed: false, revision: null, busy: true });
  } finally {
    await relay.close();
    t.cleanup();
  }
});

test("a quiet sync that finds the lock held leaves it alone and does not fail the agent's session", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  try {
    const ctx = realContext(t, { sleep: async () => {} });
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    writeFileSync(lockPath(ctx), `${process.pid} ${Date.now()}`);
    const before = readFileSync(lockPath(ctx), "utf8");
    assert.equal((await sync(ctx, { quiet: true })).busy, true);
    assert.equal(readFileSync(lockPath(ctx), "utf8"), before, "the holder's lock is not touched");
  } finally {
    await relay.close();
    t.cleanup();
  }
});
