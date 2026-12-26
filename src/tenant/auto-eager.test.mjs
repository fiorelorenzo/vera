import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAN_START_TOOL_KEY, PROFILE_LIST_TOOL_KEY, addWhereRoom, autoEagerKeys } from "./auto-eager.mjs";

test("a voice that drives a browser and reaches the escalation server has the profile listing eager, under that server's key", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["hindsight", "escalation", "browser"] }), [PROFILE_LIST_TOOL_KEY]);
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "escalation", "browser-studio"] }), [PROFILE_LIST_TOOL_KEY], "both mounted: the new server's, never both");
});

test("a voice of a tenant with no escalation server has nothing eager: the dispatch server, which listed the profiles before, is retired", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["hindsight", "dispatch", "browser"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "browser-studio"] }), []);
});

test("a voice with no browser, or neither server, gets nothing it did not ask for", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "hindsight"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["escalation", "hindsight"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["browser", "browser-studio"] }), []);
  assert.deepEqual(autoEagerKeys({}), []);
});

test("plan_start is loaded where the voice has room for it, and searched for where it has not", () => {
  const mounted = ["read", PLAN_START_TOOL_KEY];
  const loaded = (room, tools = mounted) => {
    const eager = ["read"];
    addWhereRoom(eager, tools, (keys) => keys.length <= room);
    return eager;
  };
  assert.deepEqual(loaded(2), ["read", PLAN_START_TOOL_KEY]);
  assert.deepEqual(loaded(1), ["read"]);
  assert.deepEqual(loaded(2, ["read"]), ["read"], "a voice without planning is given nothing");
});
