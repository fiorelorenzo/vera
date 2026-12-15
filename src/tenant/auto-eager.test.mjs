import { test } from "node:test";
import assert from "node:assert/strict";
import { PROFILE_LIST_TOOL_KEY, PROFILE_LIST_TOOL_KEY_ON_DISPATCH, autoEagerKeys } from "./auto-eager.mjs";

test("a voice that drives a browser and reaches the escalation server has the profile listing eager, under that server's key", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["hindsight", "escalation", "browser"] }), [PROFILE_LIST_TOOL_KEY]);
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "escalation", "browser-studio"] }), [PROFILE_LIST_TOOL_KEY], "both mounted: the new server's, never both");
});

test("a voice of a tenant with no escalation server keeps the listing it has on the dispatch server", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["hindsight", "dispatch", "browser"] }), [PROFILE_LIST_TOOL_KEY_ON_DISPATCH]);
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "browser-studio"] }), [PROFILE_LIST_TOOL_KEY_ON_DISPATCH]);
});

test("a voice with no browser, or neither server, gets nothing it did not ask for", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "hindsight"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["escalation", "hindsight"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["browser", "browser-studio"] }), []);
  assert.deepEqual(autoEagerKeys({}), []);
});
