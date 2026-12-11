// LOR-637: two users' watches stay apart: who sees them, who changes them, who is alerted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "@assistant/core/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "@assistant/core/identity-key.mjs";
import { createAuthorizer } from "@assistant/core/identity-service.mjs";
import { ownsRecord, stampOf } from "@assistant/core/scope.mjs";
import { createEngine } from "./engine.mjs";
import { createWatchStore } from "./store.mjs";
import { createTools } from "./tools.mjs";

const KEY = "w".repeat(64);
const tenant = {
  access: { owner: "a@example.com", ownerUserId: "uA", member: { grants: [] } },
  roles: [],
  inbox: { senders: [{ name: "a", userId: "uA", tokenRef: "TA" }, { name: "b", userId: "uB", tokenRef: "TB" }] },
};
const as = (uid, email) => ({ headers: { [IDENTITY_HEADER]: signIdentity({ uid, email, aud: "watch" }, KEY) } });
const A = as("uA", "a@example.com");
const B = as("uB", "b@example.com");

function setup(t, { t: tn = tenant, seed } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "watch-multi-"));
  const keyFile = join(dir, "identity.key");
  writeFileSync(keyFile, `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = keyFile;
  t.after(() => { delete process.env[IDENTITY_KEY_FILE_ENV]; rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "watch.json");
  if (seed) writeFileSync(path, JSON.stringify({ watches: seed }));
  const alerts = [];
  let n = 0;
  const engine = createEngine({
    store: createWatchStore(path),
    fetchPage: async (url) => ({ url, text: "available" }),
    alert: async (a) => { alerts.push(a); },
    id: () => `w${++n}`,
    access: { owns: (w, caller) => ownsRecord(tn, caller, w.userId), stamp: stampOf },
  });
  const tools = createTools({ engine, authorize: (headers) => createAuthorizer({ tenant: tn, tenantId: "t", aud: "watch" })(headers) });
  return { engine, tools, alerts, path };
}
const create = (tools, who, over = {}) => tools.call("watch_create", { title: "Tent", url: "https://shop.example/t", condition: "contains", value: "available", ...over }, who);

test("each user lists only their own watches, and the same page and rule can be watched by both", async (t) => {
  const { tools } = setup(t);
  assert.equal((await create(tools, A)).isError, false);
  assert.equal((await create(tools, B)).isError, false, "B's watch is not a duplicate of A's");
  assert.equal((await create(tools, B, { title: "Boat", url: "https://shop.example/b" })).isError, false);
  assert.match((await tools.call("watch_list", {}, A)).text, /Tent/);
  assert.doesNotMatch((await tools.call("watch_list", {}, A)).text, /Boat/);
  assert.equal((await tools.call("watch_list", {}, B)).text.match(/shop\.example/g).length, 2, "B's two watches");
});

test("B cannot check, pause, resume or delete A's watch, and gets the answer an unknown id gets", async (t) => {
  const { tools, engine } = setup(t);
  await create(tools, A);
  const id = engine.list(A.caller)[0]?.id ?? "w1";
  for (const [name, expected] of [["watch_pause", "no such watch"], ["watch_resume", "no such watch"], ["watch_delete", "no such watch"]]) {
    const theirs = await tools.call(name, { id }, B);
    const missing = await tools.call(name, { id: "nope" }, B);
    assert.deepEqual([theirs.isError, theirs.text], [true, expected], name);
    assert.deepEqual(theirs, missing, `${name} answers like an unknown id`);
  }
  const check = await tools.call("watch_check_now", { id }, B);
  assert.equal(check.isError, true);
  assert.equal(check.text, (await tools.call("watch_check_now", { id: "nope" }, B)).text);
  assert.match((await tools.call("watch_list", {}, A)).text, /Tent/, "A's watch is untouched");
  assert.equal((await tools.call("watch_pause", { id }, A)).isError, false);
  assert.equal((await tools.call("watch_delete", { id }, A)).isError, false);
});

test("an alert goes to the user who made the watch", async (t) => {
  const { tools, engine, alerts } = setup(t);
  await create(tools, A);
  await create(tools, B, { url: "https://other.example/b" });
  await engine.tick();
  assert.deepEqual(alerts.map((a) => a.userId).sort(), ["uA", "uB"]);
});

test("a legacy watch with no user is the owner's and nobody else's", async (t) => {
  const legacy = { id: "old", title: "Old", url: "https://old.example/", condition: "change", value: "", intervalMinutes: 60, status: "active", createdAt: "2026-01-01T00:00:00Z", nextCheckAt: "2026-01-01T00:00:00Z", checks: 0, lastCheckedAt: null, lastHash: null, lastValue: null, matched: false, failures: 0, failureStreak: 0, error: null, sent: [], pending: [] };
  const { tools } = setup(t, { seed: [legacy] });
  assert.match((await tools.call("watch_list", {}, A)).text, /Old/);
  assert.equal((await tools.call("watch_list", {}, B)).text, "No watches.");
  assert.equal((await tools.call("watch_delete", { id: "old" }, B)).isError, true);
});

test("no identity, a forged one and another audience are refused", async (t) => {
  const { tools } = setup(t);
  assert.equal((await tools.call("watch_list", {}, { headers: {} })).isError, true);
  const forged = { headers: { [IDENTITY_HEADER]: signIdentity({ uid: "uA", email: "a@example.com", aud: "watch" }, "z".repeat(64)) } };
  assert.equal((await tools.call("watch_list", {}, forged)).isError, true);
  const other = { headers: { [IDENTITY_HEADER]: signIdentity({ uid: "uA", email: "a@example.com", aud: "dispatch" }, KEY) } };
  assert.equal((await tools.call("watch_list", {}, other)).isError, true);
});
