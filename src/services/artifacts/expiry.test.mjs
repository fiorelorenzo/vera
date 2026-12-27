import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactStore } from "./store.mjs";

const DAY = 86400 * 1000;
const HTML = "<!doctype html><title>x</title><p>hello</p>";
const BODY = { slug: "demo-one", title: "Demo", project: "vera", question: "A or B?", html: HTML };
const access = { owns: () => true, stamp: () => ({ userId: "u1" }) };

function setup() {
  const clock = { t: Date.parse("2026-11-01T10:00:00Z") };
  const dir = mkdtempSync(join(tmpdir(), "artifacts-expiry-"));
  const made = createArtifactStore({ dir, access, now: () => clock.t });
  const store = { ...made, publish: (body) => made.publish(body, { userId: "u1" }) };
  return { clock, dir, store };
}
const code = async (p) => p.then(() => null, (e) => e.code);

test("expiresInDays: null is never swept, by the hourly sweep or a manual one with days 0", async () => {
  const { clock, store } = setup();
  const r = await store.publish({ ...BODY, expiresInDays: null });
  assert.equal(r.expiresAt, null);
  clock.t += 400 * DAY;
  assert.deepEqual((await store.sweep()).removed, []);
  assert.deepEqual((await store.sweep({ days: 0.001 })).removed, []);
  assert.equal((await store.get("demo-one")).expiresAt, null);
});

test("expiresInDays: 2 is swept after its date and not before", async () => {
  const { clock, store } = setup();
  const r = await store.publish({ ...BODY, expiresInDays: 2 });
  assert.equal(r.expiresAt, "2026-11-03T10:00:00Z");
  assert.equal((await store.get("demo-one")).expiresAt, "2026-11-03T10:00:00.000Z");
  clock.t += 2 * DAY - 1000;
  assert.deepEqual((await store.sweep()).removed, []);
  clock.t += 2000;
  assert.deepEqual((await store.sweep({ dryRun: true })).removed, ["demo-one"]);
  assert.deepEqual((await store.sweep()).removed, ["demo-one"]);
});

test("the default is the installation's 14 days and a replace recomputes the expiry", async () => {
  const { clock, store } = setup();
  await store.publish(BODY);
  assert.equal((await store.get("demo-one")).expiresAt, "2026-11-15T10:00:00.000Z");
  clock.t += 5 * DAY;
  await store.publish({ ...BODY, replace: true, expiresInDays: 1 });
  assert.equal((await store.get("demo-one")).expiresAt, "2026-11-07T10:00:00.000Z");
});

test("a manifest with no expiresAt goes at createdAt + 14 days", async () => {
  const { clock, dir, store } = setup();
  await store.publish(BODY);
  const file = join(dir, "demo-one", "artifact.json");
  const m = JSON.parse(readFileSync(file, "utf8"));
  delete m.expiresAt;
  writeFileSync(file, JSON.stringify(m));
  const view = await store.get("demo-one");
  assert.equal(view.expiresAt, "2026-11-15T10:00:00.000Z");
  assert.equal("legacyExpiry" in view, false);
  clock.t += 13 * DAY;
  assert.deepEqual((await store.sweep()).removed, []);
  clock.t += 2 * DAY;
  assert.deepEqual((await store.sweep()).removed, ["demo-one"]);
  assert.equal(existsSync(join(dir, "demo-one")), false);
});

test("an invalid expiresInDays is a 400", async () => {
  const { store } = setup();
  for (const bad of [0, 366, 1.5, "3", -1, NaN]) assert.equal(await code(store.publish({ ...BODY, expiresInDays: bad })), "invalid_field", String(bad));
});

test("the list carries expiresAt", async () => {
  const { store } = setup();
  await store.publish({ ...BODY, expiresInDays: null });
  await store.publish({ ...BODY, slug: "demo-two", expiresInDays: 3 });
  const items = await store.list();
  assert.deepEqual(items.map((i) => [i.slug, i.expiresAt]).sort(), [["demo-one", null], ["demo-two", "2026-11-04T10:00:00.000Z"]]);
});
