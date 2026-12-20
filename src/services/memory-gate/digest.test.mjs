import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDigest, readDigestState } from "./digest.mjs";
import { createConflictStore } from "./conflicts.mjs";
import { isAppPath } from "../../shared/push-path.mjs";
import { isTag } from "../../shared/push-tags.mjs";

const DAY = 86_400_000;
const EARLY = Date.parse("2026-12-19T07:00:00Z");
const SLOT_PASSED = Date.parse("2026-12-19T10:00:00Z");

const tenant = (over = {}) => ({
  id: "example",
  locale: { default: "en", timezone: "UTC" },
  persona: { name: "Vera" },
  access: { owner: "ada@example.com", ownerUserId: "u-ada" },
  roles: [],
  inbox: { senders: [{ userId: "u-ada", email: "ada@example.com" }, { userId: "u-bo", email: "bo@example.com" }, { userId: "u-cy", email: "cy@example.com" }] },
  servers: [{ memory: "personal", identity: "home" }, { memory: "group", identity: "team" }],
  ...over,
});

let dir;
let store;
let sent;
let clock;

const push = async (payload, options) => {
  sent.push({ payload, userId: options.userId ?? null });
  return { sent: 1, failed: [], dropped: 0 };
};
const side = (id) => ({ id, text: `memory ${id}`, type: "world", date: new Date(SLOT_PASSED - DAY).toISOString(), tags: [] });
const open = (id) => ({ id, a: side(`${id}-a`), b: side(`${id}-b`), class: "real_conflict", reason: "r", priority: 1, state: "open", source: "scan", eligible: false, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" });
const settled = (id, days) => ({ ...open(id), state: "settled", settled: { invalidated: `${id}-a`, at: new Date(SLOT_PASSED - days * DAY).toISOString() } });
const seed = (bank, ...records) => store.update(bank, (data) => { for (const r of records) data.records[r.id] = r; });

/** A digest whose clock starts before the slot and moves to after it, as a gate that has been running since the night before. */
function digestOf(t = tenant(), pauses) {
  const digest = createDigest({ dir, conflicts: store, pauses, loadTenant: () => t, push, now: () => clock });
  return digest;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-digest-"));
  store = createConflictStore(join(dir, "conflicts"));
  sent = [];
  clock = EARLY;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a person with three open questions gets one push that opens the Maintenance tab, and a person with none gets nothing", async () => {
  seed("home-u-bo", open("q1"), open("q2"), open("q3"));
  const digest = digestOf();
  assert.equal(await digest.tick(), 0, "before the slot nothing goes");
  clock = SLOT_PASSED;
  await digest.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].userId, "u-bo");
  assert.equal(sent[0].payload.text, "3 open questions.");
  assert.equal(sent[0].payload.path, "/memory?view=maintenance");
  assert.ok(isAppPath(sent[0].payload.path) && isTag(sent[0].payload.tag));
  assert.match(sent[0].payload.from, /memory upkeep/);
});

test("what was set aside automatically in the last week is counted, older settlements and other people's are not", async () => {
  seed("home-u-bo", settled("s1", 2), settled("s2", 5), settled("old", 9), open("q1"));
  seed("home-u-cy", settled("old2", 20));
  const digest = digestOf();
  clock = SLOT_PASSED;
  await digest.tick();
  assert.deepEqual(sent.map((s) => [s.userId, s.payload.text]), [["u-bo", "1 open question, 2 memories set aside automatically this week."]]);
});

test("a question the re-check closed as not a contradiction is no open question and no change: a person with nothing else is told nothing", async () => {
  const dismissed = (id) => ({ ...open(id), state: "dismissed", dismissed: { reason: "not a contradiction on re-check", at: new Date(SLOT_PASSED - DAY).toISOString() } });
  seed("home-u-bo", dismissed("d1"), dismissed("d2"));
  const digest = digestOf();
  clock = SLOT_PASSED;
  await digest.tick();
  assert.deepEqual(sent, []);
});

test("an administrator hears about the group archive in the same push, a member never does", async () => {
  seed("team", open("g1"), open("g2"));
  seed("home", open("h1"));
  const t = tenant({ roles: [{ name: "ops", admin: true, members: ["bo@example.com"] }] });
  const digest = digestOf(t);
  clock = SLOT_PASSED;
  await digest.tick();
  const byUser = Object.fromEntries(sent.map((s) => [s.userId, s.payload.text]));
  assert.deepEqual(byUser, { "u-ada": "1 open question. Group archive: 2 open questions.", "u-bo": "Group archive: 2 open questions." });
  assert.equal(sent.length, 2, "one push per person, and none for the member with nothing of their own");
});

test("an archive the person paused is left out", async () => {
  seed("home-u-bo", open("q1"));
  const digest = digestOf(tenant(), { isPaused: (bank) => bank === "home-u-bo" });
  clock = SLOT_PASSED;
  await digest.tick();
  assert.deepEqual(sent, []);
});

test("the words follow the tenant's language", async () => {
  seed("home-u-bo", open("q1"), settled("s1", 1), settled("s2", 1));
  const digest = digestOf(tenant({ locale: { default: "it-IT", timezone: "UTC" } }));
  clock = SLOT_PASSED;
  await digest.tick();
  assert.equal(sent[0].payload.text, "1 domanda aperta, 2 memorie messe da parte in automatico questa settimana.");
  assert.match(sent[0].payload.from, /manutenzione della memoria/);
});

test("a restart in the same week pushes nobody twice, and the next week's slot pushes again", async () => {
  seed("home-u-bo", open("q1"));
  const first = digestOf();
  clock = SLOT_PASSED;
  await first.tick();
  assert.equal(sent.length, 1);
  assert.equal(readDigestState(dir).lastSent, "2026-12-19T09:00:00.000Z");

  clock = EARLY + 3 * DAY;
  const restarted = digestOf();
  clock = SLOT_PASSED + 3 * DAY;
  await restarted.tick();
  assert.equal(sent.length, 1, "three days later is the same week");

  clock = SLOT_PASSED + 7 * DAY;
  await restarted.tick();
  assert.equal(sent.length, 2);
});

test("with the cleanup schedule off nothing is pushed and no slot is marked", async () => {
  seed("home-u-bo", open("q1"));
  const digest = digestOf(tenant({ memory: { cleanup: { schedule: "off" } } }));
  clock = SLOT_PASSED;
  await digest.tick();
  assert.deepEqual(sent, []);
  assert.equal(existsSync(join(dir, "digest.json")), false);
});

test("a push that fails does not stop the others, and is not tried again the same week", async () => {
  seed("home-u-bo", open("q1"));
  seed("home", open("h1"));
  const failing = async (payload, options) => {
    if (options.userId === "u-ada") throw new Error("push is down");
    return push(payload, options);
  };
  const digest = createDigest({ dir, conflicts: store, loadTenant: () => tenant(), push: failing, now: () => clock });
  clock = SLOT_PASSED;
  assert.equal(await digest.tick(), 1);
  assert.deepEqual(sent.map((s) => s.userId), ["u-bo"]);
  clock = SLOT_PASSED + DAY;
  await digest.tick();
  assert.equal(sent.length, 1);
});
