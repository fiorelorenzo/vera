// The tools that can be asked about: the hook and the escalation decision read one list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GATED_TOOLS, SECRET_TOOL, isBrowserMount } from "./gated-tools.mjs";

test("the list holds the tools that act on a page, and no read, no script and no password fill", () => {
  for (const acts of ["click", "drag", "fill", "fill_form", "type_text", "press_key", "upload_file", "handle_dialog", "navigate_page"]) assert.equal(GATED_TOOLS.has(acts), true, acts);
  for (const never of ["take_snapshot", "list_pages", "take_screenshot", "request_secret", "evaluate_script", SECRET_TOOL]) assert.equal(GATED_TOOLS.has(never), false, never);
});

test("a browser mount is `browser` or `browser-<profile>` and nothing that merely starts with those letters", () => {
  for (const ok of ["browser", "browser-acme", "browser-studio"]) assert.equal(isBrowserMount(ok), true, ok);
  for (const no of ["browserish", "browser-", "browser-../x", "chat", "", undefined, 5]) assert.equal(isBrowserMount(no), false, String(no));
});
