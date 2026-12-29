import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { artifactsLedger, createArtifactsWatch, readManifests, scanArtifacts, artifactTag, GROUP_MS, CORRECTION_MS, SETTLING_MS, RETRY_MS, WINDOW_MS } from "./artifacts-watch.mjs";
import { isTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const START = Date.parse("2026-10-19T10:00:00Z");

function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifacts-watch-"));
  const dir = path.join(root, "artifacts");
  fs.mkdirSync(dir);
  const statePath = path.join(root, "state", "artifacts-pushed.json");
  return { root, dir, statePath, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const OWNER = "u-owner";

function publish(dir, slug, { createdAt = new Date(START).toISOString(), title = `Title of ${slug}`, project = "vera", manifestSlug = slug, userId = OWNER, share } = {}) {
  fs.mkdirSync(path.join(dir, slug), { recursive: true });
  fs.writeFileSync(path.join(dir, slug, "index.html"), "<h1>x</h1>");
  fs.writeFileSync(path.join(dir, slug, "artifact.json"), JSON.stringify({ slug: manifestSlug, title, project, question: "q", createdAt, by: "omp", ...(userId === null ? {} : { userId }), ...(share === undefined ? {} : { share }) }));
}

const words = () => notificationsIn("en");

function watch(b, { now = () => START, startedAt = START, groupMs = 0, standing, push, close } = {}) {
  const pushes = [];
  const closes = [];
  const w = createArtifactsWatch({
    dir: b.dir,
    statePath: b.statePath,
    now,
    startedAt,
    words,
    groupMs,
    standing,
    push: push ?? (async (payload) => { pushes.push(payload); return { sent: 1 }; }),
    close: close ?? (async (tags) => { closes.push(tags); }),
  });
  return { w, pushes, closes };
}

test("a new artifact is pushed once, tagged for the cross-device close, linking to its page", async () => {
  const b = box();
  try {
    publish(b.dir, "aria-browser-panel", { title: "Browser panel", project: "vera" });
    const { w, pushes } = watch(b);
    await w.tick();
    await w.tick();
    assert.equal(pushes.length, 1, "the second pass finds it already pushed");
    assert.deepEqual(pushes[0], { from: "Browser panel", text: "To look at.", tag: "artifact-aria-browser-panel", path: "/artifacts/aria-browser-panel" });
    assert.ok(isTag(pushes[0].tag), "the tag has the shape ENG-600's close accepts");
  } finally {
    b.done();
  }
});

test("a restart does not push again: the ledger is on disk", async () => {
  const b = box();
  try {
    publish(b.dir, "sketch-one");
    const first = watch(b);
    await first.w.tick();
    const second = watch(b);
    await second.w.tick();
    assert.equal(first.pushes.length, 1);
    assert.equal(second.pushes.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(b.statePath, "utf8")).pushed["sketch-one"].outcome, "sent");
  } finally {
    b.done();
  }
});

test("an artifact older than the watcher's start minus the window is recorded and never pushed", async () => {
  const b = box();
  try {
    publish(b.dir, "old-one", { createdAt: new Date(START - WINDOW_MS - 60_000).toISOString() });
    publish(b.dir, "just-inside", { createdAt: new Date(START - WINDOW_MS + 60_000).toISOString() });
    const { w, pushes } = watch(b);
    await w.tick();
    assert.deepEqual(pushes.map((p) => p.tag), ["artifact-just-inside"]);
    assert.equal(w.state.pushed["old-one"].outcome, "old");
    await w.tick();
    assert.equal(pushes.length, 1);
  } finally {
    b.done();
  }
});

test("a slug published again after a close is a new artifact and is pushed again", async () => {
  const b = box();
  try {
    publish(b.dir, "again", { createdAt: new Date(START).toISOString() });
    const { w, pushes } = watch(b);
    await w.tick();
    fs.rmSync(path.join(b.dir, "again"), { recursive: true });
    await w.tick();
    publish(b.dir, "again", { createdAt: new Date(START - 1000).toISOString() });
    await w.tick();
    assert.equal(pushes.length, 2);
  } finally {
    b.done();
  }
});

test("a page replaced while its notification stands is a correction: nothing is pushed, and closing it still takes the notification down", async () => {
  const b = box();
  try {
    publish(b.dir, "draft");
    const { w, pushes, closes } = watch(b);
    await w.tick();
    publish(b.dir, "draft", { createdAt: new Date(START + 1000).toISOString(), title: "Draft, corrected" });
    await w.tick();
    assert.equal(pushes.length, 1);
    fs.rmSync(path.join(b.dir, "draft"), { recursive: true });
    await w.tick();
    assert.deepEqual(closes, [["artifact-draft"]]);
  } finally {
    b.done();
  }
});

test("a page replaced after its notification left the devices, or a day later, is told again", async () => {
  const b = box();
  try {
    let clock = START;
    let onDevice = true;
    publish(b.dir, "draft");
    const { w, pushes } = watch(b, { now: () => clock, standing: () => onDevice });
    await w.tick();
    const replace = async (after) => {
      clock += after;
      publish(b.dir, "draft", { createdAt: new Date(clock).toISOString() });
      await w.tick();
      return pushes.length;
    };
    onDevice = false;
    assert.equal(await replace(SETTLING_MS - 1), 1, "a phone push held back is not recorded yet");
    assert.equal(await replace(2), 2, "nothing stands any more");
    onDevice = true;
    assert.equal(await replace(CORRECTION_MS - 1), 2);
    assert.equal(await replace(2), 3, "a day after it was told");
  } finally {
    b.done();
  }
});

test("artifacts published within a minute are one notification, which stays until every one of them is gone", async () => {
  const b = box();
  try {
    let clock = START;
    const { w, pushes, closes } = watch(b, { now: () => clock, groupMs: GROUP_MS });
    publish(b.dir, "face", { title: "Vera's face" });
    await w.tick();
    clock += GROUP_MS - 1000;
    publish(b.dir, "logo", { title: "The logo", createdAt: new Date(clock).toISOString() });
    await w.tick();
    assert.equal(pushes.length, 0, "the first one waits for company");
    clock += 1000;
    await w.tick();
    await w.tick();
    assert.deepEqual(pushes, [{ from: "2 things to look at", text: "Vera's face, The logo", tag: "artifacts-face", path: "/artifacts" }]);
    assert.ok(isTag(pushes[0].tag));
    fs.rmSync(path.join(b.dir, "face"), { recursive: true });
    await w.tick();
    assert.deepEqual(closes, [], "the other one is still there to look at");
    fs.rmSync(path.join(b.dir, "logo"), { recursive: true });
    await w.tick();
    assert.deepEqual(closes, [["artifacts-face"]]);
  } finally {
    b.done();
  }
});

test("a push that reached no device is retried, then given up on after the retry window", async () => {
  const b = box();
  try {
    publish(b.dir, "unreached");
    let clock = START;
    let calls = 0;
    const { w } = watch(b, { now: () => clock, push: async () => { calls += 1; return { sent: 0, reason: "no subscriptions recorded" }; } });
    await w.tick();
    await w.tick();
    assert.equal(calls, 2, "tried on every pass inside the window");
    assert.equal(w.state.pushed.unreached, undefined);
    clock = START + RETRY_MS + 1000;
    await w.tick();
    assert.equal(w.state.pushed.unreached.outcome, "unreached");
    await w.tick();
    assert.equal(calls, 3, "given up: not tried again");
  } finally {
    b.done();
  }
});

test("a push that throws is treated as not delivered, and a scheduled phone wave counts as delivered", async () => {
  const b = box();
  try {
    publish(b.dir, "boom");
    publish(b.dir, "held-behind-desktop", { userId: "u-kim" });
    const { w } = watch(b, {
      push: async (payload) => {
        if (payload.tag === "artifact-boom") throw new Error("push service down");
        return { sent: 0, escalation: { devices: 1, afterMs: 120000 } };
      },
    });
    await w.tick();
    assert.equal(w.state.pushed.boom, undefined);
    assert.equal(w.state.pushed["held-behind-desktop"].outcome, "sent");
  } finally {
    b.done();
  }
});

test("a closed artifact's notification is closed once, and its record is forgotten after the keep period", async () => {
  const b = box();
  try {
    publish(b.dir, "closing");
    let clock = START;
    const { w, closes } = watch(b, { now: () => clock });
    await w.tick();
    fs.rmSync(path.join(b.dir, "closing"), { recursive: true });
    await w.tick();
    await w.tick();
    assert.deepEqual(closes, [["artifact-closing"]]);
    clock = START + 31 * 24 * 60 * 60 * 1000;
    await w.tick();
    assert.equal(w.state.pushed.closing, undefined);
  } finally {
    b.done();
  }
});

test("a listing that fails for any reason but the directory not existing closes nothing and forgets nothing", async () => {
  const b = box();
  try {
    publish(b.dir, "kept-one");
    let clock = START;
    const { w, closes } = watch(b, { now: () => clock });
    await w.tick();
    const aside = path.join(b.root, "aside");
    fs.renameSync(b.dir, aside);
    fs.writeFileSync(b.dir, "not a directory");
    clock = START + 31 * 24 * 60 * 60 * 1000;
    await w.tick();
    assert.deepEqual(closes, [], "ENOTDIR is not 'every artifact was closed'");
    assert.equal(w.state.pushed["kept-one"].closedAt, undefined);
    assert.equal(w.state.pushed["kept-one"].outcome, "sent", "and the record is not pruned either");
    fs.rmSync(b.dir);
    fs.renameSync(aside, b.dir);
    await w.tick();
    assert.deepEqual(closes, [], "the artifact is still there once the directory reads again");
  } finally {
    b.done();
  }
});

test("a missing directory is a complete empty look, and an artifact whose manifest broke is not a closed one", async () => {
  const b = box();
  try {
    publish(b.dir, "broken-later");
    const { w, closes } = watch(b);
    await w.tick();
    publish(b.dir, "gone-one");
    await w.tick();
    fs.writeFileSync(path.join(b.dir, "broken-later", "artifact.json"), "{half");
    fs.rmSync(path.join(b.dir, "gone-one"), { recursive: true });
    await w.tick();
    assert.deepEqual(closes, [["artifact-gone-one"]]);
    assert.deepEqual(scanArtifacts(path.join(b.root, "nowhere")), { manifests: [], slugs: new Set(), complete: true });
    const scanned = scanArtifacts(b.dir);
    assert.deepEqual([...scanned.slugs], ["broken-later"]);
    assert.deepEqual(scanned.manifests, []);
  } finally {
    b.done();
  }
});

test("readManifests skips what is not a published artifact: dot dirs, bad slugs, symlinks, mismatched or broken manifests", () => {
  const b = box();
  try {
    publish(b.dir, "good-one");
    publish(b.dir, ".tmp-staging");
    publish(b.dir, "Bad_Slug");
    publish(b.dir, "mismatch", { manifestSlug: "other" });
    publish(b.dir, "no-title", { title: "   " });
    publish(b.dir, "bad-date", { createdAt: "not a date" });
    fs.mkdirSync(path.join(b.dir, "broken-json"));
    fs.writeFileSync(path.join(b.dir, "broken-json", "artifact.json"), "{nope");
    fs.mkdirSync(path.join(b.dir, "huge"));
    fs.writeFileSync(path.join(b.dir, "huge", "artifact.json"), " ".repeat(20_000));
    fs.mkdirSync(path.join(b.dir, "linked-target"));
    fs.writeFileSync(path.join(b.dir, "linked-target", "artifact.json"), "{}");
    fs.symlinkSync(path.join(b.dir, "good-one"), path.join(b.dir, "via-link"));
    fs.mkdirSync(path.join(b.dir, "manifest-link"));
    fs.symlinkSync(path.join(b.dir, "good-one", "artifact.json"), path.join(b.dir, "manifest-link", "artifact.json"));
    fs.writeFileSync(path.join(b.dir, "a-file"), "x");
    assert.deepEqual(readManifests(b.dir).map((m) => m.slug), ["good-one"]);
    assert.deepEqual(readManifests(path.join(b.root, "does-not-exist")), []);
  } finally {
    b.done();
  }
});

test("a title is clipped and flattened before it reaches a notification", () => {
  const b = box();
  try {
    publish(b.dir, "long-title", { title: `${"a".repeat(300)}\nsecond line`, project: "p".repeat(200) });
    const [m] = readManifests(b.dir);
    assert.ok(m.title.length <= 160 && !m.title.includes("\n"));
  } finally {
    b.done();
  }
});

test("artifactTag is the artifact- prefix plus the slug", () => {
  assert.equal(artifactTag("x1"), "artifact-x1");
});

test("with several users the push and the close go to the person the manifest names, and one that names nobody is nobody's", async () => {
  const b = box();
  try {
    publish(b.dir, "for-sam", { userId: "u-sam" });
    publish(b.dir, "for-nobody-named", { userId: null });
    publish(b.dir, "bad-stamp", { userId: "not a user id!" });
    const pushes = [];
    const closes = [];
    const make = () =>
      createArtifactsWatch({
        dir: b.dir,
        statePath: b.statePath,
        now: () => START,
        startedAt: START,
        words,
        groupMs: 0,
        push: async (payload, opts) => { pushes.push([payload.tag, opts.userId]); return { sent: 1 }; },
        close: async (tags, opts) => { closes.push([tags, opts.userId]); },
      });
    await make().tick();
    assert.deepEqual(pushes.sort(), [["artifact-for-sam", "u-sam"]], "nothing for the unstamped ones");
    assert.equal(readManifests(b.dir).find((m) => m.slug === "bad-stamp").userId, undefined, "a value that is not a user id is no stamp");
    // A restart remembers whose it was: the close still reaches that person's devices.
    fs.rmSync(path.join(b.dir, "for-sam"), { recursive: true });
    await make().tick();
    assert.deepEqual(closes, [[["artifact-for-sam"], "u-sam"]]);
  } finally {
    b.done();
  }
});

// The audience of an artifact is its owner, the people it is shared with, and, shared with everyone, every subscriber.
function sharing(b, { subscribers = () => [], teamsOn = () => false, now = () => START, push } = {}) {
  const pushes = [];
  const closes = [];
  const w = createArtifactsWatch({
    dir: b.dir,
    statePath: b.statePath,
    now,
    startedAt: START,
    words,
    groupMs: 0,
    subscribers,
    teamsOn,
    push: push ?? (async (payload, opts) => { pushes.push([payload.tag, payload.path, opts.userId]); return { sent: 1 }; }),
    close: async (tags, opts) => { closes.push([tags, opts.userId]); },
  });
  return { w, pushes, closes };
}
const setShare = (b, slug, share) => {
  const file = path.join(b.dir, slug, "artifact.json");
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  if (share) m.share = share;
  else delete m.share;
  fs.writeFileSync(file, JSON.stringify(m));
};

test("a person the artifact is shared with later is pushed once on the next pass, and never twice", async () => {
  const b = box();
  try {
    publish(b.dir, "late", { userId: "u-sam" });
    const first = sharing(b);
    await first.w.tick();
    assert.deepEqual(first.pushes, [["artifact-late", "/artifacts/late", "u-sam"]]);
    setShare(b, "late", { everyone: false, users: ["u-kim"] });
    await first.w.tick();
    await first.w.tick();
    assert.deepEqual(first.pushes.slice(1), [["artifact-late", "/artifacts/late", "u-kim"]], "same tag and path, only the new person");
    // A restart still knows who was pushed.
    const second = sharing(b);
    await second.w.tick();
    assert.deepEqual(second.pushes, []);
    assert.deepEqual(second.w.state.pushed.late.userIds, ["u-sam", "u-kim"]);
  } finally {
    b.done();
  }
});

test("a person taken off the share has the notification closed while the artifact stays, and one named twice is pushed once", async () => {
  const b = box();
  try {
    publish(b.dir, "kept", { userId: "u-sam", share: { everyone: false, users: ["u-kim", "u-kim", "u-sam"] } });
    const { w, pushes, closes } = sharing(b);
    await w.tick();
    assert.deepEqual(pushes.map((p) => p[2]).sort(), ["u-kim", "u-sam"]);
    setShare(b, "kept", null);
    await w.tick();
    await w.tick();
    assert.deepEqual(closes, [[["artifact-kept"], "u-kim"]], "only the person removed, once");
    assert.deepEqual(w.state.pushed.kept.userIds, ["u-sam"]);
    // Shared again: they are pushed again, a new share is a new notification.
    setShare(b, "kept", { everyone: false, users: ["u-kim"] });
    await w.tick();
    assert.equal(pushes.filter((p) => p[2] === "u-kim").length, 2);
  } finally {
    b.done();
  }
});

test("shared with everyone it is pushed to each subscriber, and turning that off closes it for all but the owner", async () => {
  const b = box();
  try {
    publish(b.dir, "for-all", { userId: "u-sam", share: { everyone: true, users: [] } });
    const { w, pushes, closes } = sharing(b, { subscribers: () => ["u-sam", "u-kim", null, "not a user id!", "u-lee"] });
    await w.tick();
    assert.deepEqual(pushes.map((p) => p[2]).sort(), ["u-kim", "u-lee", "u-sam"], "each person once");
    setShare(b, "for-all", null);
    await w.tick();
    assert.deepEqual(closes.map((c) => c[1]).sort(), ["u-kim", "u-lee"]);
    assert.deepEqual(w.state.pushed["for-all"].userIds, ["u-sam"]);
  } finally {
    b.done();
  }
});

test("with teams, shared with everyone it tells the owner and those named, and takes back nothing already pushed", async () => {
  const b = box();
  try {
    publish(b.dir, "for-all", { userId: "u-sam", share: { everyone: true, users: [] } });
    let teams = false;
    const subscribers = () => ["u-sam", "u-kim", "u-lee"];
    const { w, pushes, closes } = sharing(b, { subscribers, teamsOn: () => teams });
    await w.tick();
    assert.equal(pushes.length, 3);
    teams = true;
    publish(b.dir, "later", { userId: "u-sam", share: { everyone: true, users: ["u-lee"] } });
    await w.tick();
    assert.deepEqual(pushes.slice(3).map((p) => p[2]).sort(), ["u-lee", "u-sam"]);
    assert.deepEqual(closes, [], "what everyone was told stays on their devices");
  } finally {
    b.done();
  }
});

test("closing the artifact closes the notification for every person recorded, one close each", async () => {
  const b = box();
  try {
    publish(b.dir, "gone", { userId: "u-sam", share: { everyone: false, users: ["u-kim", "u-lee"] } });
    const { w, closes } = sharing(b);
    await w.tick();
    fs.rmSync(path.join(b.dir, "gone"), { recursive: true });
    await w.tick();
    await w.tick();
    assert.deepEqual(closes.map((c) => c[1]).sort(), ["u-kim", "u-lee", "u-sam"]);
    assert.ok(closes.every((c) => c[0].length === 1 && c[0][0] === "artifact-gone"));
  } finally {
    b.done();
  }
});

test("a ledger written before sharing, with one userId, still loads: the close reaches that person and a share adds to it", async () => {
  const b = box();
  try {
    publish(b.dir, "old-shape", { userId: "u-sam" });
    publish(b.dir, "old-closed", { userId: "u-lee" });
    fs.mkdirSync(path.dirname(b.statePath), { recursive: true });
    const createdAt = new Date(START).toISOString();
    fs.writeFileSync(b.statePath, JSON.stringify({ pushed: { "old-shape": { createdAt, at: START, outcome: "sent", userId: "u-sam" }, "old-closed": { createdAt, at: START, outcome: "sent", userId: "u-lee" } } }));
    const { w, pushes, closes } = sharing(b);
    await w.tick();
    assert.deepEqual(pushes, [], "nobody already pushed is pushed again");
    setShare(b, "old-shape", { everyone: false, users: ["u-kim"] });
    fs.rmSync(path.join(b.dir, "old-closed"), { recursive: true });
    await w.tick();
    assert.deepEqual(pushes.map((p) => p[2]), ["u-kim"]);
    assert.deepEqual(closes, [[["artifact-old-closed"], "u-lee"]]);
    assert.deepEqual(w.state.pushed["old-shape"].userIds, ["u-sam", "u-kim"]);
  } finally {
    b.done();
  }
});

test("a share that names a person with no device is retried for the window from the first try, then given up on", async () => {
  const b = box();
  try {
    publish(b.dir, "no-device", { userId: "u-sam" });
    let clock = START;
    const attempts = [];
    const { w } = sharing(b, { now: () => clock, push: async (_p, { userId }) => { attempts.push(userId); return userId === "u-kim" ? { sent: 0, reason: "no subscriptions recorded" } : { sent: 1 }; } });
    await w.tick();
    clock = START + 3 * RETRY_MS;
    setShare(b, "no-device", { everyone: false, users: ["u-kim"] });
    await w.tick();
    await w.tick();
    assert.equal(attempts.filter((u) => u === "u-kim").length, 2, "a late share is not given up on at once, whatever the artifact's age");
    clock += RETRY_MS + 1000;
    await w.tick();
    await w.tick();
    assert.equal(attempts.filter((u) => u === "u-kim").length, 3, "given up after the window");
    assert.deepEqual(w.state.pushed["no-device"].gaveUp, ["u-kim"]);
  } finally {
    b.done();
  }
});

test("a share in a manifest is read like the service reads it: ids by pattern, at most fifty, none when empty", () => {
  const b = box();
  try {
    publish(b.dir, "wide", { share: { everyone: false, users: ["u-ok", "not ok", 7, "u-ok", ...Array.from({ length: 60 }, (_, i) => `u${i}`)] } });
    publish(b.dir, "empty", { share: { everyone: false, users: [] } });
    publish(b.dir, "junk", { share: "everyone" });
    const found = Object.fromEntries(readManifests(b.dir).map((m) => [m.slug, m.share]));
    assert.equal(found.wide.users.length, 50);
    assert.deepEqual(found.wide.users.slice(0, 2), ["u-ok", "u0"]);
    assert.equal(found.empty, undefined);
    assert.equal(found.junk, undefined);
  } finally {
    b.done();
  }
});

test("a public link is nobody's audience: turning it on or off pushes to no one, and its secret is in no payload, manifest read or ledger", async () => {
  const b = box();
  const secret = Array.from({ length: 32 }, (_, i) => "abcdefghijklmnop"[(i * 7) % 16]).join("");
  try {
    publish(b.dir, "linked", { userId: "u-sam" });
    const first = sharing(b, { subscribers: () => ["u-sam", "u-kim", null] });
    await first.w.tick();
    const seen = [];
    const withSecret = (m) => { const f = path.join(b.dir, "linked", "artifact.json"); const j = JSON.parse(fs.readFileSync(f, "utf8")); if (m) j.publicToken = secret; else delete j.publicToken; fs.writeFileSync(f, JSON.stringify(j)); };
    withSecret(true);
    seen.push(...readManifests(b.dir));
    await first.w.tick();
    withSecret(false);
    await first.w.tick();
    withSecret(true);
    const restarted = sharing(b, { subscribers: () => ["u-sam", "u-kim", null] });
    await restarted.w.tick();
    assert.deepEqual(first.pushes, [["artifact-linked", "/artifacts/linked", "u-sam"]], "only the owner, once, and nobody new for a link");
    assert.deepEqual(restarted.pushes, []);
    assert.deepEqual(first.closes, [], "an owner's link being on or off closes nothing");
    for (const text of [JSON.stringify(first.pushes), JSON.stringify(seen), JSON.stringify(restarted.w.state), fs.readFileSync(b.statePath, "utf8")]) {
      assert.equal(text.includes(secret), false);
    }
    // The payload as the transport receives it, whole.
    const payloads = [];
    const again = createArtifactsWatch({ dir: b.dir, statePath: path.join(b.root, "other.json"), now: () => START, startedAt: START, words, groupMs: 0, push: async (p) => { payloads.push(p); return { sent: 1 }; } });
    await again.tick();
    assert.equal(payloads.length, 1);
    assert.equal(JSON.stringify(payloads).includes(secret), false);
    assert.deepEqual(Object.keys(payloads[0]).sort(), ["from", "path", "tag", "text"]);
  } finally {
    b.done();
  }
});

test("a machine's artifact is pushed under the machine's name, and not at all with its notifications off", async () => {
  const b = box();
  try {
    publish(b.dir, "loud-report", { title: "Loud", project: "vera" });
    publish(b.dir, "quiet-report", { title: "Quiet", project: "vera" });
    for (const [slug, push] of [["loud-report", true], ["quiet-report", false]]) {
      const file = path.join(b.dir, slug, "artifact.json");
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), machine: { name: "Work laptop", push } }));
    }
    const { w, pushes } = watch(b);
    await w.tick();
    assert.deepEqual(pushes.map(({ from, text }) => [from, text]), [["Loud", "To look at. From Work laptop."]]);
  } finally {
    b.done();
  }
});

test("an erased person is taken out of the ledger, and is told of nothing again while a manifest still names them", async () => {
  const b = box();
  try {
    const [ada, grace] = ["a".repeat(24), "b".repeat(24)];
    publish(b.dir, "shared", { userId: ada, share: { everyone: false, users: [grace] } });
    const pushes = [];
    const erased = new Set();
    const w = createArtifactsWatch({ dir: b.dir, statePath: b.statePath, now: () => START, startedAt: START, words, groupMs: 0, gone: (id) => erased.has(id), push: async (payload, { userId }) => (pushes.push(userId), { sent: 1 }) });
    await w.tick();
    assert.deepEqual(pushes, [ada, grace]);

    erased.add(ada);
    assert.equal(w.names(ada), 1);
    assert.equal(w.forget(ada), 1);
    await w.tick();
    assert.equal(pushes.length, 2);
    assert.ok(!fs.readFileSync(b.statePath, "utf8").includes(ada));
    assert.equal(artifactsLedger(b.statePath).names(grace), 1, "the other person's record stays");
  } finally {
    b.done();
  }
});
