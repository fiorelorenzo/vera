import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDatabaseStamp, settleDatabase } from "./database-stamp.mjs";
import { writeStamp } from "./reembed.mjs";
import { updatePaths } from "./state.mjs";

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

test("a live installation is never pointed elsewhere by a render: not to an outside database, not to another one, not back", () => {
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
    for (const next of [env("other.example.test"), BUNDLED_ENV]) {
      assert.throws(settle(state, env("db.example.test"), next), (err) => /in the database db\.example\.test:5432\/memory/.test(err.message) && /hindsight-database\.json/.test(err.message) && !err.message.includes(PASSWORD));
    }
    // Switched off and on again, the file gone: the stamp still says where the memory is.
    assert.throws(settle(state, null, BUNDLED_ENV), /in the database db\.example\.test/);
  });
});
