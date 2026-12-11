// LOR-1120: a person's approval settings (omp's own choices), the role's bound on them, what a run is started with, and the tenant file's words for both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { APPROVAL_MODES, DEFAULT_ASK, bashPatterns, capsLoosenedBeyond, checkAgainstCap, clampMode, defaultApproval, effectiveApproval, exceedsCap, parseApproval } from "./approval.mjs";
import { accessOf } from "./capabilities.mjs";
import { parseTenantText } from "./tenant.mjs";

const HOMEBASE = join(dirname(fileURLToPath(import.meta.url)), "tenant.homebase.fixture.yaml");

const team = (roles = [], member = {}) => ({ access: { owner: "owner@example.com", member }, roles });

test("the modes are omp's own, least permissive first, and a cap is read against that order", () => {
  assert.deepEqual([...APPROVAL_MODES], ["always-ask-cached", "always-ask", "write", "yolo"]);
  assert.equal(exceedsCap("yolo", { maxMode: "write" }), true);
  assert.equal(exceedsCap("write", { maxMode: "write" }), false);
  assert.equal(exceedsCap("always-ask-cached", { maxMode: "always-ask" }), false);
  assert.equal(exceedsCap("yolo", { maxMode: null }), false, "no cap holds nothing back");
  assert.equal(clampMode("yolo", { maxMode: "always-ask" }), "always-ask");
  assert.equal(clampMode("always-ask-cached", { maxMode: "write" }), "always-ask-cached", "a stricter choice stays");
});

test("what a role leaves is read from its own field, the built-in member role's from access.member, and an administrator holds no bound", () => {
  const tenant = team([{ name: "ops", admin: true, members: ["boss@example.com"] }, { name: "juniors", members: ["jo@example.com"], approval: { maxMode: "always-ask", allowPatterns: false } }], { approval: { maxMode: "write" } });
  assert.deepEqual(accessOf(tenant, "jo@example.com").approval, { maxMode: "always-ask", allowPatterns: false });
  assert.deepEqual(accessOf(tenant, "anyone@example.com").approval, { maxMode: "write", allowPatterns: true });
  assert.deepEqual(accessOf(tenant, "boss@example.com").approval, { maxMode: null, allowPatterns: true });
  assert.deepEqual(accessOf(tenant, "owner@example.com").approval, { maxMode: null, allowPatterns: true });
  assert.deepEqual(accessOf(team(), "anyone@example.com").approval, { maxMode: null, allowPatterns: true }, "a role that says nothing holds nothing back");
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

test("a run is started with the person's choice or the default, cut to the role, and what was cut is said", () => {
  const tenant = team([{ name: "juniors", members: ["jo@example.com"], approval: { maxMode: "always-ask", allowPatterns: false } }]);
  const alone = effectiveApproval(tenant, "free@example.com", { mode: "yolo", allow: ["pnpm test*"] });
  assert.deepEqual([alone.effective.mode, alone.effective.allow, alone.limited], ["yolo", ["pnpm test*"], { mode: false, allow: false }]);
  const cut = effectiveApproval(tenant, "jo@example.com", { mode: "yolo", allow: ["pnpm test*"], ask: ["rm *"] });
  assert.deepEqual([cut.effective.mode, cut.effective.allow, cut.effective.ask, cut.limited], ["always-ask", [], ["rm *"], { mode: true, allow: true }]);
  assert.equal(cut.chosen.mode, "yolo", "what they chose is kept apart from what runs");
  assert.deepEqual(effectiveApproval(tenant, "jo@example.com").effective, { mode: "always-ask", ask: [...DEFAULT_ASK], allow: [], restrictedFolders: [] }, "the default is cut too");
});

test("omp's rules are the ones that ask first and then the ones that never do, so a command in both asks", () => {
  assert.deepEqual(bashPatterns({ ask: ["git push*"], allow: ["git *"] }), [{ match: "git push*", approval: "prompt" }, { match: "git *", approval: "allow" }]);
});

test("a change of roles that frees someone more than the actor is free is named; one that does not is not", () => {
  const before = team([{ name: "juniors", members: ["jo@example.com"], approval: { maxMode: "always-ask", allowPatterns: false } }, { name: "mgrs", members: ["max@example.com"], approval: { maxMode: "write", allowPatterns: false } }]);
  const loosened = team([{ name: "juniors", members: ["jo@example.com"], approval: { maxMode: "yolo", allowPatterns: true } }, { name: "mgrs", members: ["max@example.com"], approval: { maxMode: "write", allowPatterns: false } }]);
  assert.deepEqual(capsLoosenedBeyond(before, loosened, "max@example.com").sort(), ["approval commands that never ask", "approval mode yolo"]);
  assert.deepEqual(capsLoosenedBeyond(before, loosened, "owner@example.com"), [], "an administrator may give anything");
  const tighter = team([{ name: "juniors", members: ["jo@example.com"], approval: { maxMode: "always-ask-cached", allowPatterns: false } }, { name: "mgrs", members: ["max@example.com"], approval: { maxMode: "write", allowPatterns: false } }]);
  assert.deepEqual(capsLoosenedBeyond(before, tighter, "max@example.com"), []);
  const up = team([{ name: "juniors", members: ["jo@example.com"], approval: { maxMode: "write", allowPatterns: false } }, { name: "mgrs", members: ["max@example.com"], approval: { maxMode: "write", allowPatterns: false } }]);
  assert.deepEqual(capsLoosenedBeyond(before, up, "max@example.com"), [], "up to the actor's own is theirs to give");
});

test("the tenant file: dispatch.approval has a default, a role carries its cap, and the two keys it replaced no longer load", () => {
  const raw = readFileSync(HOMEBASE, "utf8");
  const tenant = parseTenantText(raw, "tenant.yaml");
  assert.deepEqual(defaultApproval(tenant), { mode: "yolo", ask: [...DEFAULT_ASK], allow: [], restrictedFolders: [] });

  const doc = parse(raw);
  doc.dispatch = { ...doc.dispatch, approval: { mode: "write", allow: ["pnpm test*"] } };
  doc.roles = [{ name: "juniors", capabilities: {}, members: ["jo@example.com"], grants: ["dispatch.use"], approval: { maxMode: "always-ask", allowPatterns: false } }];
  const set = parseTenantText(stringify(doc), "tenant.yaml");
  assert.deepEqual([set.dispatch.approval.mode, set.dispatch.approval.allow, set.dispatch.approval.ask.length > 0], ["write", ["pnpm test*"], true]);
  assert.deepEqual(set.roles[0].approval, { maxMode: "always-ask", allowPatterns: false });

  for (const key of ["protectedBranches", "askBeforeRisky"]) {
    const old = parse(raw);
    old.dispatch = { ...old.dispatch };
    old.dispatch[key] = key === "askBeforeRisky" ? true : ["main"];
    assert.throws(() => parseTenantText(stringify(old), "tenant.yaml"), new RegExp(`dispatch\\.${key} was removed \\(LOR-1120\\)`));
  }
  const bad = parse(raw);
  bad.dispatch = { ...bad.dispatch, approval: { mode: "reckless" } };
  assert.throws(() => parseTenantText(stringify(bad), "tenant.yaml"));
  const admin = parse(raw);
  admin.roles = [{ name: "ops", capabilities: {}, members: ["boss@example.com"], admin: true, approval: { maxMode: "write" } }];
  assert.throws(() => parseTenantText(stringify(admin), "tenant.yaml"), /holds no bound/);
});
