// A person's approval settings (omp's own choices) and what a run is started with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APPROVAL_MODES, DEFAULT_ASK, bashPatterns, checkAgainstCap, clampMode, defaultApproval, effectiveApproval, exceedsCap, parseApproval } from "./approval.mjs";

test("the modes are omp's own, least permissive first, and a cap is read against that order", () => {
  assert.deepEqual([...APPROVAL_MODES], ["always-ask-cached", "always-ask", "write", "yolo"]);
  assert.equal(exceedsCap("yolo", { maxMode: "write" }), true);
  assert.equal(exceedsCap("write", { maxMode: "write" }), false);
  assert.equal(exceedsCap("always-ask-cached", { maxMode: "always-ask" }), false);
  assert.equal(exceedsCap("yolo", { maxMode: null }), false, "no cap holds nothing back");
  assert.equal(clampMode("yolo", { maxMode: "always-ask" }), "always-ask");
  assert.equal(clampMode("always-ask-cached", { maxMode: "write" }), "always-ask-cached", "a stricter choice stays");
});

test("a change names a setting, a mode from the list, or text lists; null puts a field back to the default", () => {
  assert.deepEqual(parseApproval({ mode: "write", ask: [" a  b ", "a b"], allow: [], restrictedFolders: ["~/x"] }).value, { mode: "write", ask: ["a b"], allow: [], restrictedFolders: ["~/x"] });
  assert.deepEqual(parseApproval({ mode: null }).value, { mode: null });
  for (const bad of [null, [], "yolo", {}, { mode: "off" }, { ask: "x" }, { ask: [{}] }, { other: 1 }]) assert.ok(parseApproval(bad).problem, JSON.stringify(bad));
});

test("a change is checked against the cap: a looser mode, and commands that never ask where the role takes them away", () => {
  const cap = { maxMode: "write", allowPatterns: false };
  assert.match(checkAgainstCap({ mode: "yolo" }, cap), /write at most/);
  assert.match(checkAgainstCap({ allow: ["x *"] }, cap), /never ask/);
  assert.equal(checkAgainstCap({ mode: "write", allow: [], ask: ["x"] }, cap), null);
  assert.equal(checkAgainstCap({ mode: null, allow: null }, cap), null, "going back to the default is never refused: the run cuts it");
  assert.equal(checkAgainstCap({ mode: "yolo", allow: ["x"] }, { maxMode: null, allowPatterns: true }), null);
});

test("a run is started with the person's choice or the installation's default; no role cuts it any more", () => {
  const cut = effectiveApproval({}, "jo@example.com", { mode: "always-ask", allow: ["pnpm test*"], ask: ["rm *"] });
  assert.deepEqual([cut.effective.mode, cut.effective.allow, cut.effective.ask, cut.limited], ["always-ask", ["pnpm test*"], ["rm *"], { mode: false, allow: false }]);
  assert.deepEqual(effectiveApproval({}, "jo@example.com").effective, defaultApproval(), "no choice is the default");
  assert.deepEqual(defaultApproval(), { mode: "yolo", ask: [...DEFAULT_ASK], allow: [], restrictedFolders: [] });
});

test("omp's rules are the ones that ask first and then the ones that never do, so a command in both asks", () => {
  assert.deepEqual(bashPatterns({ ask: ["git push*"], allow: ["git *"] }), [{ match: "git push*", approval: "prompt" }, { match: "git *", approval: "allow" }]);
});
