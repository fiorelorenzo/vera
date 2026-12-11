// One list of gated tools: the shim's mutating set, the hook and the escalation decision all read it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GATED_TOOLS, PAGE_MUTATING_TOOLS, SECRET_TOOL, isBrowserMount } from "./gated-tools.mjs";

test("the list holds every page-changing tool plus fill_secret, and no read", () => {
  assert.deepEqual([...GATED_TOOLS].sort(), [...PAGE_MUTATING_TOOLS, SECRET_TOOL].sort());
  for (const read of ["take_snapshot", "list_pages", "take_screenshot", "request_secret"]) assert.equal(GATED_TOOLS.has(read), false, read);
});

test("a browser mount is `browser` or `browser-<profile>` and nothing that merely starts with those letters", () => {
  for (const ok of ["browser", "browser-acme", "browser-studio"]) assert.equal(isBrowserMount(ok), true, ok);
  for (const no of ["browserish", "browser-", "browser-../x", "chat", "", undefined, 5]) assert.equal(isBrowserMount(no), false, String(no));
});
