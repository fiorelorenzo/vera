// LOR-1120: what a run's omp is told of how to ask, as the YAML a settings overlay carries: omp's own keys, parsed back to exactly what the person chose, whatever they typed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { DENIED_TOOLS, RESEARCH_APPROVAL, approvalOverlay, approvalPin } from "./approval-overlay.mjs";

test("the person's commands and folders are omp's own settings: the ones that ask first, then the ones that never do, and the folders", () => {
  const text = approvalOverlay({ ask: ["git push*", "rm *"], allow: ["pnpm test*"], restrictedFolders: ["~/private-notes", "docs/private"] });
  assert.deepEqual(parse(text), {
    tools: { approval: { eval: "deny", browser: "deny", computer: "deny", debug: "deny" }, restrictedFolders: ["~/private-notes", "docs/private"] },
    bash: { patterns: [{ match: "git push*", approval: "prompt" }, { match: "rm *", approval: "prompt" }, { match: "pnpm test*", approval: "allow" }] },
  });
});

test("the four tools no tool call shows the guards are denied in every mode, whatever else is chosen, and an empty choice writes no other key", () => {
  assert.deepEqual(DENIED_TOOLS, ["eval", "browser", "computer", "debug"]);
  assert.deepEqual(parse(approvalOverlay({ ask: [], allow: [], restrictedFolders: [] })), { tools: { approval: { eval: "deny", browser: "deny", computer: "deny", debug: "deny" } } });
  assert.deepEqual(parse(approvalOverlay(RESEARCH_APPROVAL)), parse(approvalOverlay({ ask: [], allow: [], restrictedFolders: [] })));
});

test("what a person typed cannot break out of its line: quotes, colons, hashes, braces and unicode come back as they were", () => {
  const nasty = ['echo "a": {b}', "echo 'x' # not a comment", "a\\b", "tools: {approval: {bash: allow}}", "\u00e9\u4e2d *", "- list *", "key: value"];
  const parsed = parse(approvalOverlay({ ask: nasty, allow: [], restrictedFolders: nasty }));
  assert.deepEqual(parsed.bash.patterns.map((rule) => rule.match), nasty);
  assert.deepEqual(parsed.tools.restrictedFolders, nasty);
  assert.deepEqual(Object.keys(parsed), ["tools", "bash"], "nothing a person typed became a key of its own");
  assert.deepEqual(Object.keys(parsed.tools.approval), DENIED_TOOLS);
});

test("the pin names every setting the overlay writes, with the same values, and the two that widen an allow rule are off (LOR-1163)", () => {
  const approval = { mode: "always-ask", ask: ["git push*", "rm *"], allow: ["pnpm test*"], restrictedFolders: ["~/private-notes"] };
  const overlay = parse(approvalOverlay(approval));
  const pin = approvalPin(approval);
  assert.equal(pin["tools.approvalMode"], "always-ask");
  assert.deepEqual(pin["tools.approval"], overlay.tools.approval);
  assert.deepEqual(pin["tools.restrictedFolders"], overlay.tools.restrictedFolders);
  assert.deepEqual(pin["bash.patterns"], overlay.bash.patterns);
  assert.equal(pin["bash.allowCompoundCommands"], false);
  assert.deepEqual(pin["bash.allowedEnvVars"], []);
  assert.deepEqual(approvalPin({ mode: "yolo", ask: [], allow: [], restrictedFolders: [] })["bash.patterns"], [], "no list of the person's is an empty one, never one left to the repository");
});
