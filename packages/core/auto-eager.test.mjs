import { test } from "node:test";
import assert from "node:assert/strict";
import { PROFILE_LIST_TOOL_KEY, autoEagerKeys } from "./auto-eager.mjs";

test("a voice that drives a browser and reaches the dispatch server has the profile listing eager", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["hindsight", "dispatch", "browser"] }), [PROFILE_LIST_TOOL_KEY]);
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "browser-studio"] }), [PROFILE_LIST_TOOL_KEY]);
});

test("a voice with no browser, or no dispatch server, gets nothing it did not ask for", () => {
  assert.deepEqual(autoEagerKeys({ servers: ["dispatch", "hindsight"] }), []);
  assert.deepEqual(autoEagerKeys({ servers: ["browser", "browser-studio"] }), []);
  assert.deepEqual(autoEagerKeys({}), []);
});
