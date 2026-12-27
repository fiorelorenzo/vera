// The records an earlier release left naming nobody: given to the owner once, as each service starts, and nobody's when written so afterwards.
// Each store is read through its own reader, so what is asserted is what the service answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createArtifactStore } from "../services/artifacts/store.mjs";
import { allProfiles, mayUseProfile } from "../services/browser-broker/profile-access.mjs";
import { overview } from "../services/code/status.mjs";
import { createGateBroker } from "../services/escalation/gate-store.mjs";
import { deliverNotices } from "../services/escalation/notices.mjs";
import { createPages } from "../services/pages/pages.mjs";
import { createPageStore } from "../services/pages/store.mjs";
import { createPlanStore } from "../services/planning/store.mjs";
import { createWatchStore } from "../services/watch/store.mjs";
import { ownerMismatch } from "./owner-account.mjs";
import { ownsRecord, stampOf } from "../tenant/scope.mjs";
import { adoptUnowned, artifactPushesUnowned, artifactsUnowned, browserProfilesUnowned, cardsUnowned, gatesUnowned, handoffsUnowned, noticesUnowned, pagesUnowned, subscriptionsUnowned, watchesUnowned } from "./unowned.mjs";

const OWNER = { userId: "u-owner", email: "owner@homebase.example", isOwner: true };
const OTHER = { userId: "u-other", email: "other@homebase.example", isOwner: false };
const access = { owns: (record, caller) => ownsRecord(caller, record?.userId), stamp: stampOf };
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unowned-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o640 });
  return path;
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
/** A second pass finds nothing and leaves the bytes as they are. */
function settled(path, pass) {
  const before = readFileSync(path, "utf8");
  assert.equal(pass("u-owner"), 0, "a second start changes nothing");
  assert.equal(readFileSync(path, "utf8"), before);
}

test("pages: an old one is the owner's alone after the start; one written unstamped later is nobody's", async (t) => {
  const page = (id, over) => ({ id, title: id, content: "x", parentId: null, revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", history: [], ...over });
  const path = put(join(scratch(t), "pages.json"), { version: 1, pages: [page("a".repeat(16)), page("b".repeat(16), { userId: "u-other" })] });
  assert.equal(pagesUnowned(path, null), 1, "counted, not written");
  assert.equal(read(path).pages[0].userId, undefined);
  assert.equal(pagesUnowned(path, "u-owner"), 1);
  assert.equal(statSync(path).mode & 0o777, 0o640, "the file keeps its mode");
  const listed = (caller) => createPages({ store: createPageStore(path), access }).list({}, caller).pages.map((p) => p.id);
  assert.deepEqual([listed(OWNER), listed(OTHER)], [["a".repeat(16)], ["b".repeat(16)]]);
  settled(path, (owner) => pagesUnowned(path, owner));
  put(path, { version: 1, pages: [page("c".repeat(16))] });
  assert.deepEqual([listed(OWNER), listed(OTHER)], [[], []]);
});

test("watches: the unstamped one is given to the owner, and no other field moves", (t) => {
  const path = put(join(scratch(t), "watch.json"), { watches: [{ id: "old", url: "https://acme.example/" }, { id: "theirs", userId: "u-other" }] });
  assert.equal(watchesUnowned(path, "u-owner"), 1);
  assert.deepEqual(createWatchStore(path).all(), [{ id: "old", url: "https://acme.example/", userId: "u-owner" }, { id: "theirs", userId: "u-other" }]);
  settled(path, (owner) => watchesUnowned(path, owner));
});

test("artifacts: an old manifest opens for the owner alone, an unstamped one written later for nobody", async (t) => {
  const dir = scratch(t);
  const manifest = (slug) => put(join(dir, slug, "artifact.json"), { slug, title: slug, createdAt: "2026-12-01T00:00:00Z", expiresAt: null });
  manifest("old");
  assert.equal(artifactsUnowned(dir, "u-owner"), 1);
  manifest("later");
  const store = createArtifactStore({ dir, access });
  const listed = async (caller) => (await store.list(caller)).map((each) => each.slug);
  assert.deepEqual([await listed(OWNER), await listed(OTHER)], [["old"], []]);
});

test("gates and notices: one start stamps them, an interrupted one is finished by the next with nothing lost", async (t) => {
  const dir = scratch(t);
  const gate = (n) => `gate-00000000-0000-4000-8000-00000000000${n}`;
  for (const n of [1, 2]) put(join(dir, `${gate(n)}.json`), { id: gate(n), runId: null, kind: "gate", question: `q${n}`, options: [], createdAt: "2026-12-01T00:00:00Z" });
  // What a pass killed between its write and its rename leaves: the first gate done, the second untouched and a torn temporary file.
  put(join(dir, `${gate(1)}.json`), { ...read(join(dir, `${gate(1)}.json`)), userId: "u-owner" });
  put(join(dir, `${gate(2)}.json.tmp-1-0badc0de`), '{"id":');
  put(join(dir, "notices", "one.json"), { title: "t", text: "filed", at: 1 });
  assert.equal(gatesUnowned(dir, "u-owner"), 1);
  assert.equal(noticesUnowned(dir, "u-owner"), 1);
  const gates = createGateBroker({ dir: () => dir });
  assert.deepEqual((await gates.list({ userId: "u-owner" })).gates.map((each) => each.question), ["q1", "q2"]);
  const told = [];
  await deliverNotices(dir, async (notice) => (told.push([notice.userId, notice.text]), { sent: 1 }), () => 2);
  assert.deepEqual(told, [["u-owner", "filed"]]);
  assert.equal(gatesUnowned(dir, "u-owner"), 0);
});

test("handoffs, push subscriptions and the push ledger", (t) => {
  const dir = scratch(t);
  const record = put(join(dir, "by-profile", "acme.json"), { id: "h", profile: "acme" });
  assert.equal(handoffsUnowned(dir, "u-owner"), 1);
  assert.equal(read(record).userId, "u-owner");
  const subscriptions = put(join(dir, "subscriptions.json"), [{ endpoint: "https://push/old" }, { endpoint: "https://push/new", userId: "u-other" }]);
  assert.equal(subscriptionsUnowned(subscriptions, "u-owner"), 1);
  assert.deepEqual(read(subscriptions).map((each) => each.userId), ["u-owner", "u-other"]);
  settled(subscriptions, (owner) => subscriptionsUnowned(subscriptions, owner));
  const ledger = put(join(dir, "artifacts-pushed.json"), { pushed: { old: { outcome: "sent" }, shared: { outcome: "sent", userIds: [null, "u-other"], tags: { null: "artifacts-old" } }, theirs: { outcome: "sent", userId: "u-other" }, skipped: { outcome: "old" } } });
  assert.equal(artifactPushesUnowned(ledger, "u-owner"), 2);
  assert.deepEqual(read(ledger).pushed, { old: { outcome: "sent", userId: "u-owner" }, shared: { outcome: "sent", userIds: ["u-owner", "u-other"], tags: { "u-owner": "artifacts-old" } }, theirs: { outcome: "sent", userId: "u-other" }, skipped: { outcome: "old" } });
  settled(ledger, (owner) => artifactPushesUnowned(ledger, owner));
});

test("code cards and browser profiles name people by address: the owner's address, and only a profile made here", (t) => {
  const dir = scratch(t);
  const board = put(join(dir, "board.json"), { cards: { old: { id: "old", identifier: "ACME-1", state: "queued", createdAt: "2026-01-01T00:00:00Z" } } });
  assert.equal(cardsUnowned(board, OWNER.email), 1);
  const cards = (email) => overview({ board: read(board), status: { error: null, trackers: [], runners: [] }, email, now: 0, trackerDown: () => "" }).cards.map((each) => each.card);
  assert.deepEqual([cards(OWNER.email), cards(OTHER.email)], [["ACME-1"], []]);
  const profiles = put(join(dir, "browser-profiles.json"), { made: { createdBy: OTHER.email, owner: null }, found: { createdBy: null, owner: null } });
  assert.equal(browserProfilesUnowned(profiles, OWNER.email), 1);
  const [made] = allProfiles({ mounts: [], registry: [{ name: "made", cdpUrl: "http://127.0.0.1:9397" }], records: read(profiles) });
  assert.deepEqual([mayUseProfile({ access: { owner: OWNER.email } }, OWNER, made), mayUseProfile({ access: { owner: OWNER.email } }, OTHER, made)], [true, false]);
  assert.equal(read(profiles).found.owner, null);
});

test("plans: the ones naming nobody go to the owner, and none is made without a person", async () => {
  const asked = [];
  const store = createPlanStore({ collection: async () => ({ updateMany: async (...args) => (asked.push(args), { modifiedCount: 2 }) }) });
  assert.equal(await store.adoptUnowned("u-owner"), 2);
  assert.deepEqual(asked, [[{ $or: [{ by: null }, { by: "" }] }, { $set: { by: "u-owner" } }]]);
  await assert.rejects(() => store.create({ id: "p" }), /needs the person/);
});

test("with no owner id nothing is written and it is said once; a store that fails is left for the next start", (t) => {
  const lines = [];
  let ran = 0;
  adoptUnowned({ tenant: { access: {} }, log: (line) => lines.push(line), passes: [["pages", () => (ran += 1)], ["watches", () => (ran += 1)]] });
  assert.deepEqual([ran, lines.length], [0, 1]);
  const dir = scratch(t);
  const path = put(join(dir, "watch.json"), { watches: [{ id: "old" }] });
  adoptUnowned({ tenant: { access: { ownerUserId: "u-owner" } }, log: (line) => lines.push(line), passes: [["pages", () => { throw new Error("disk full"); }], ["watches", (owner) => watchesUnowned(path, owner)]] });
  assert.equal(read(path).watches[0].userId, "u-owner");
  assert.match(lines[1], /pages: .*disk full/);
  assert.deepEqual(readdirSync(dir), ["watch.json"], "no temporary file is left");
});

test("one damaged or locked record does not stop the others", (t) => {
  const dir = scratch(t);
  const gate = (n) => `gate-00000000-0000-4000-8000-00000000000${n}.json`;
  put(join(dir, gate(1)), "{ torn");
  const good = put(join(dir, gate(2)), { id: "g", question: "q" });
  assert.throws(() => gatesUnowned(dir, "u-owner"), (error) => error.count === 1 && /1 file\(s\)/.test(error.message));
  assert.equal(read(good).userId, "u-owner");
});

test("waiting findings and old plans of the code board are adopted with the cards", (t) => {
  const board = put(join(scratch(t), "board.json"), { cards: {}, findings: { f: { status: "new" } }, plans: { p: { status: "asking" } } });
  assert.equal(cardsUnowned(board, OWNER.email), 2);
  assert.deepEqual([read(board).findings.f.person, read(board).plans.p.person], [OWNER.email, OWNER.email]);
});

test("the owner id is trusted only as the account of access.owner", () => {
  const tenant = { access: { owner: "Owner@homebase.example", ownerUserId: "u-owner" } };
  assert.equal(ownerMismatch(tenant, "owner@homebase.example"), null);
  for (const email of [null, "other@homebase.example"]) assert.match(ownerMismatch(tenant, email), /nothing is given to it/);
});
