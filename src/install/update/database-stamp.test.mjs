import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptDatabase, beginLoading, claimOf, endLoading, halfRestoredDump, memoryUnsettled, outsideMemory, putRecordBack, readDatabaseMoved, readDatabaseStamp, settleDatabase, unsettledWhy } from "./database-stamp.mjs";
import { writeStamp } from "./reembed.mjs";
import { holdMemoryLock, memoryBusy, memoryLockFile, moveDir, removeMoveDump, updatePaths } from "./state.mjs";

const PASSWORD = ["s3", "cret"].join("");
const BUNDLED_ENV = "HINDSIGHT_API_LLM_MODEL=m1\n";
const env = (host, password = PASSWORD) => `${BUNDLED_ENV}HINDSIGHT_API_DATABASE_URL=postgresql://app:${password}@${host}:5432/memory\n`;

const withState = (body) => {
  const state = mkdtempSync(join(tmpdir(), "db-stamp-"));
  try {
    body(state);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
};
const settle = (state, previousEnv, nextEnv) => () => settleDatabase({ state, previousEnv, nextEnv });

test("a new installation names either database; only an outside one is written down", () => {
  withState((state) => {
    settle(state, null, BUNDLED_ENV)();
    assert.equal(existsSync(updatePaths(state).databaseStamp), false, "the bundled database leaves no file: nothing changes for an installation that names none");
  });
  withState((state) => {
    settle(state, null, env("db.example.test"))();
    assert.equal(readDatabaseStamp(state), "db.example.test:5432/memory");
    settle(state, env("db.example.test"), env("db.example.test", "rotated"))();
    assert.equal(readDatabaseStamp(state), "db.example.test:5432/memory");
  });
});

test("a live installation is never moved by a render: not from the bundled database to an outside one, not back", () => {
  withState((state) => {
    assert.throws(settle(state, BUNDLED_ENV, env("db.example.test")), /in the bundled Postgres.*now puts it in the database db\.example\.test:5432\/memory.*does not move a memory/s);
    assert.equal(readDatabaseStamp(state), null);
  });
  withState((state) => {
    // Memory switched off since: no file left, but a Hindsight was rendered before, so there is a memory in the volume.
    writeStamp(state, "local:default");
    assert.throws(settle(state, null, env("db.example.test")), /in the bundled Postgres/);
  });
  withState((state) => {
    settle(state, null, env("db.example.test"))();
    assert.throws(settle(state, env("db.example.test"), BUNDLED_ENV), (err) => /in the database db\.example\.test:5432\/memory/.test(err.message) && /hindsight-database\.json/.test(err.message) && !err.message.includes(PASSWORD));
    // Switched off and on again, the file gone: the stamp still says where the memory is.
    assert.throws(settle(state, null, BUNDLED_ENV), /in the database db\.example\.test/);
  });
});

test("an installation keeps one claim on its outside database, and says where its memory is and whether it is half put back", () => {
  withState((state) => {
    assert.equal(outsideMemory(state), null);
    settle(state, null, env("db.example.test"))();
    const claim = claimOf(state);
    settle(state, env("db.example.test"), env("db.example.test", "rotated"))();
    assert.equal(claimOf(state), claim, "the database is marked with it: a new one would refuse the installation its own memory");
    assert.equal(outsideMemory(state), "db.example.test:5432/memory");

    mkdirSync(updatePaths(state).dir, { recursive: true });
    const copies = (phase) => writeFileSync(updatePaths(state).data, JSON.stringify({ copies: [{ service: "hindsight", copy: "/x/dump", dump: true, done: true, phase }] }));
    copies("copied");
    assert.equal(halfRestoredDump(state), null);
    copies("restoring");
    assert.equal(halfRestoredDump(state), "/x/dump");
  });
  withState((state) => {
    writeFileSync(join(state, "hindsight.env"), BUNDLED_ENV);
    assert.equal(outsideMemory(state), null);
  });
});

test("another address for a marked database is a rename, to be confirmed by the mark: the last address it was found at is kept until it is", () => {
  withState((state) => {
    settle(state, null, env("db.example.test"))();
    const claim = claimOf(state);
    settle(state, env("db.example.test"), env("renamed.example.test"))();
    settle(state, env("renamed.example.test"), env("third.example.test"))();
    assert.deepEqual([readDatabaseStamp(state), readDatabaseMoved(state), claimOf(state)], ["third.example.test:5432/memory", "db.example.test:5432/memory", claim]);
    // Back where the mark was found: nothing left to confirm.
    settle(state, env("third.example.test"), env("db.example.test"))();
    assert.equal(readDatabaseMoved(state), null);
  });
});

test("a restore puts the memory where and as the backup had it, so the render that follows accepts it; a bundled one on a bundled installation writes nothing", () => {
  withState((state) => {
    adoptDatabase(state, null);
    assert.equal(existsSync(updatePaths(state).databaseStamp), false);
    // A fresh installation, bundled, restored from a backup of an outside one.
    writeFileSync(join(state, "hindsight.env"), BUNDLED_ENV);
    adoptDatabase(state, "db.example.test:5432/memory", "11111111-1111-4111-8111-111111111111");
    settle(state, BUNDLED_ENV, env("db.example.test"))();
    assert.equal(claimOf(state), "11111111-1111-4111-8111-111111111111");
    // And back: an outside installation restored from a bundled backup.
    adoptDatabase(state, null);
    settle(state, env("db.example.test"), BUNDLED_ENV)();
  });
});

test("a memory being loaded stands unsettled until it is said to be served; a bundled installation keeps no record afterwards, and a record can be put back", () => {
  withState((state) => {
    assert.equal(memoryUnsettled(state), null);
    const before = beginLoading(state, { by: "move", from: "bundled", to: "db.example.test:5432/memory" });
    assert.equal(before, null);
    assert.deepEqual(memoryUnsettled(state), { by: "move", from: "bundled", to: "db.example.test:5432/memory" });
    assert.match(unsettledWhy(memoryUnsettled(state)), /from the bundled Postgres.*to the database db\.example\.test:5432\/memory.*veractl memory move/);
    // A second load over the first (a resume) still knows that there was no record.
    beginLoading(state, { by: "restore", from: "bundled", to: "bundled" });
    endLoading(state, "bundled");
    assert.equal(existsSync(updatePaths(state).databaseStamp), false);

    beginLoading(state, { by: "move", from: "bundled", to: "db.example.test:5432/memory" });
    endLoading(state, "db.example.test:5432/memory");
    assert.equal(memoryUnsettled(state), null);
    assert.equal(outsideMemory(state), "db.example.test:5432/memory");
    const claim = claimOf(state);
    const kept = beginLoading(state, { by: "move", from: "db.example.test:5432/memory", to: "bundled" });
    putRecordBack(state, kept);
    assert.equal(memoryUnsettled(state), null);
    assert.equal(claimOf(state), claim);
  });
});

test("the memory's lock holds off other processes, not its holder, and the dump a killed move left is removed unless one is at work", () => {
  withState((state) => {
    mkdirSync(moveDir(state), { recursive: true });
    const dump = join(moveDir(state), "memory.dump");
    writeFileSync(dump, "x");
    writeFileSync(memoryLockFile(state), JSON.stringify({ pid: 1, heartbeat: new Date().toISOString() }));
    assert.equal(memoryBusy(state), true);
    removeMoveDump(state);
    assert.equal(existsSync(dump), true);
    assert.equal(memoryBusy(state, Date.now() + 600_000), false, "a lock whose holder died stops beating");
    rmSync(memoryLockFile(state));
    const release = holdMemoryLock(state);
    assert.equal(memoryBusy(state), false);
    release();
    removeMoveDump(state);
    assert.equal(existsSync(dump), false);
  });
});
