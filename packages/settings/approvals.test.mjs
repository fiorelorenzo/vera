// LOR-1120: how a person's assignments ask for approval, kept per person (the signed identity's user id) and bounded by the role: what is stored, what a run is started with, what a
// role's cap refuses at saving and cuts at the next run, who may ask, and the route's shape over HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ASK } from "@assistant/core/approval.mjs";
import { createApprovals } from "./approvals.mjs";
import { createServer } from "./http.mjs";
import { ADMIN, ALICE, BOB, NOBODY, READER, can } from "./test-support.mjs";

const KEY = "k".repeat(40);

/** A tenant of two roles beside the built-in member role: `juniors` (Alice) may go no looser than `write` and name no command that never asks. */
const tenantOf = ({ cap = { maxMode: "write", allowPatterns: false }, dispatch } = {}) => ({
  access: { owner: "owner@example.com", member: { grants: ["dispatch.use"] } },
  roles: [
    { name: "ops", admin: true, members: [ADMIN.email], grants: [] },
    { name: "juniors", members: [ALICE.email], grants: ["dispatch.use"], ...(cap ? { approval: cap } : {}) },
  ],
  ...(dispatch ? { dispatch } : {}),
});

function rig({ tenant = tenantOf() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "approvals-"));
  const file = join(dir, "settings", "approval-preferences.json");
  const audited = [];
  const state = { tenant };
  const approvals = createApprovals({ audit: { record: (entry) => audited.push(entry) }, can, tenantNow: async () => state.tenant, file });
  return { approvals, audited, file, state, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a person who set nothing starts from the installation's default, and says so", async () => {
  const r = rig();
  try {
    const answer = await r.approvals.read(BOB);
    assert.equal(answer.effective.mode, "yolo");
    assert.deepEqual(answer.effective.ask, [...DEFAULT_ASK]);
    assert.deepEqual(answer.set, { mode: false, ask: false, allow: false, restrictedFolders: false });
    assert.deepEqual(answer.cap, { maxMode: null, allowPatterns: true });
    assert.deepEqual(answer.modes, ["always-ask-cached", "always-ask", "write", "yolo"]);
  } finally {
    r.done();
  }
});

test("the operator's default is what an unset field reads, and a change of it reaches people who set nothing", async () => {
  const r = rig({ tenant: tenantOf({ dispatch: { approval: { mode: "write", ask: ["rm *"], allow: ["pnpm test*"], restrictedFolders: ["~/keys"] } } }) });
  try {
    const answer = await r.approvals.read(BOB);
    assert.deepEqual([answer.effective.mode, answer.effective.ask, answer.effective.allow, answer.effective.restrictedFolders], ["write", ["rm *"], ["pnpm test*"], ["~/keys"]]);
    await r.approvals.write(BOB, { ask: ["git clean*"] });
    r.state.tenant = tenantOf({ dispatch: { approval: { mode: "always-ask", ask: ["rm *"], allow: [], restrictedFolders: [] } } });
    const later = await r.approvals.read(BOB);
    assert.deepEqual([later.effective.mode, later.effective.ask, later.set.ask, later.set.mode], ["always-ask", ["git clean*"], true, false], "their own field stays theirs; the rest follows the default");
  } finally {
    r.done();
  }
});

test("two people keep their own: one person's choice never reaches another's, and the file is theirs alone (0600)", async () => {
  const r = rig();
  try {
    await r.approvals.write(BOB, { mode: "always-ask", ask: ["git push*"], restrictedFolders: ["~/private-notes"] });
    await r.approvals.write(ALICE, { mode: "write", allow: [] });
    const bob = await r.approvals.read(BOB);
    const alice = await r.approvals.read(ALICE);
    assert.deepEqual([bob.effective.mode, bob.effective.ask, bob.effective.restrictedFolders], ["always-ask", ["git push*"], ["~/private-notes"]]);
    assert.deepEqual([alice.effective.mode, alice.effective.ask], ["write", [...DEFAULT_ASK]]);
    assert.equal(statSync(r.file).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(r.file, "utf8"))).sort(), [ALICE.userId, BOB.userId].sort(), "keyed by the signed identity's user id");
  } finally {
    r.done();
  }
});

test("null puts a field back to the default, and a person with nothing left set has no entry", async () => {
  const r = rig();
  try {
    await r.approvals.write(BOB, { mode: "write", ask: ["a *"] });
    const back = await r.approvals.write(BOB, { mode: null });
    assert.deepEqual([back.effective.mode, back.set.mode, back.effective.ask], ["yolo", false, ["a *"]]);
    await r.approvals.write(BOB, { ask: null });
    assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), {});
  } finally {
    r.done();
  }
});

test("a list is tidied the way omp reads it: trimmed, spaces collapsed, no duplicates, nothing empty", async () => {
  const r = rig();
  try {
    const answer = await r.approvals.write(BOB, { ask: ["  git   push*  ", "git push*", "", "rm -rf *"], allow: ["pnpm   test*"] });
    assert.deepEqual([answer.settings.ask, answer.settings.allow], [["git push*", "rm -rf *"], ["pnpm test*"]]);
  } finally {
    r.done();
  }
});

test("what is not a setting, a mode or a list of text is refused with the reason, and nothing is written", async () => {
  const r = rig();
  try {
    const refuse = async (body, pattern) => assert.rejects(r.approvals.write(BOB, body), (error) => error.status === 422 && pattern.test(error.message));
    await refuse({ mode: "reckless" }, /mode is one of/);
    await refuse({ ask: "git push" }, /is a list/);
    await refuse({ ask: [1] }, /text only/);
    await refuse({ restrictedFolders: ["~/keys\n/etc"] }, /line break/);
    await refuse({ ask: Array.from({ length: 41 }, (_, i) => `cmd${i} *`) }, /more than 40/);
    await refuse({ restrictedFolders: ["x".repeat(301)] }, /longer than 300/);
    await refuse({}, /say what to change/);
    await refuse({ userId: ALICE.userId, mode: "write" }, /userId is not a setting/);
    assert.throws(() => readFileSync(r.file, "utf8"), /ENOENT/);
  } finally {
    r.done();
  }
});

test("the role's cap refuses at saving: a mode looser than it allows and a list of commands that never ask, audited, with the reason", async () => {
  const r = rig();
  try {
    await assert.rejects(r.approvals.write(ALICE, { mode: "yolo" }), (error) => error.status === 422 && error.code === "capped" && /allows write at most/.test(error.message));
    await assert.rejects(r.approvals.write(ALICE, { allow: ["pnpm test*"] }), (error) => error.status === 422 && /never ask/.test(error.message));
    assert.deepEqual(r.audited.filter((entry) => entry.outcome === "denied").map((entry) => entry.action), ["approvals.set", "approvals.set"]);
    const ok = await r.approvals.write(ALICE, { mode: "always-ask" });
    assert.equal(ok.effective.mode, "always-ask");
    assert.deepEqual(ok.cap, { maxMode: "write", allowPatterns: false });
    // Another person's role is not hers: Bob holds no cap.
    assert.equal((await r.approvals.write(BOB, { mode: "yolo", allow: ["pnpm test*"] })).effective.mode, "yolo");
    // An administrator holds none either, whatever a role says of the people around them.
    assert.equal((await r.approvals.write(ADMIN, { mode: "yolo" })).effective.mode, "yolo");
  } finally {
    r.done();
  }
});

test("lowering a role's cap applies to the next run without anyone saving anything: the saved choice stays, what a run is started with is cut", async () => {
  const r = rig({ tenant: tenantOf({ cap: null }) });
  try {
    await r.approvals.write(ALICE, { mode: "yolo", allow: ["pnpm test*"] });
    assert.deepEqual((await r.approvals.read(ALICE)).effective, { mode: "yolo", ask: [...DEFAULT_ASK], allow: ["pnpm test*"], restrictedFolders: [] });
    r.state.tenant = tenantOf();
    const cut = await r.approvals.read(ALICE);
    assert.deepEqual([cut.settings.mode, cut.effective.mode, cut.settings.allow, cut.effective.allow], ["yolo", "write", ["pnpm test*"], []]);
    assert.deepEqual(cut.limited, { mode: true, allow: true });
  } finally {
    r.done();
  }
});

test("only a person who may give assignments asks, and only for themself: no capability is a 403 audited, an identity with no user id is refused", async () => {
  const r = rig();
  try {
    for (const caller of [READER, NOBODY]) {
      await assert.rejects(r.approvals.read(caller), (error) => error.status === 403 && /dispatch\.use/.test(error.message));
      await assert.rejects(r.approvals.write(caller, { mode: "write" }), (error) => error.status === 403);
    }
    assert.equal(r.audited.filter((entry) => entry.outcome === "denied" && entry.detail.capability === "dispatch.use").length, 4);
    await assert.rejects(r.approvals.read({ email: BOB.email }), (error) => error.status === 400);
    r.state.tenant = null;
    await assert.rejects(r.approvals.read(BOB), (error) => error.status === 409 && error.code === "broken");
  } finally {
    r.done();
  }
});

test("over HTTP: the key and a named person in front of it, the caller's own settings on GET, a change on PUT, and a refusal as a 422 with its code", async (t) => {
  const r = rig();
  const people = { bob: BOB, alice: ALICE };
  const server = createServer({
    settings: {},
    approvals: r.approvals,
    bearer: () => KEY,
    identify: (headers) => (people[headers["x-assistant-identity"]] ? { ok: true, caller: people[headers["x-assistant-identity"]] } : { ok: false, status: 401, reason: "the request names nobody" }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    r.done();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, as, body, bearer = KEY) => {
    const res = await fetch(`${base}/v1/approvals`, { method, headers: { authorization: `Bearer ${bearer}`, ...(as ? { "x-assistant-identity": as } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await call("GET", "bob", undefined, "wrong".repeat(10))).status, 401);
  assert.equal((await call("GET", null)).status, 401);
  const put = await call("PUT", "bob", { mode: "always-ask" });
  assert.deepEqual([put.status, put.json.effective.mode], [200, "always-ask"]);
  assert.equal((await call("GET", "bob")).json.effective.mode, "always-ask");
  const alice = (await call("GET", "alice")).json;
  assert.deepEqual([alice.settings.mode, alice.effective.mode, alice.limited.mode], ["yolo", "write", true], "Alice reads her own, not Bob's: the default, cut to her role's cap");
  const refused = await call("PUT", "alice", { mode: "yolo" });
  assert.deepEqual([refused.status, refused.json.ok, refused.json.code], [422, false, "capped"]);
  assert.equal((await call("DELETE", "bob")).status, 404);
});
