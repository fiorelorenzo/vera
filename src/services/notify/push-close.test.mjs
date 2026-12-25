// The request files the head leaves and the records of what was pushed and closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync, mkdirSync, symlinkSync, utimesSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCloseRequest,
  drainCloseRequests,
  readClosed,
  recordClosed,
  recordPending,
  takePending,
  wasClosedSince,
  REQUEST_MAX_AGE_MS,
  REQUEST_MAX_BYTES,
  TMP_MAX_AGE_MS,
  CLOSED_KEEP_MS,
  CLOSED_MAX_ENTRIES,
  PENDING_KEEP_MS,
  PENDING_MAX_ENTRIES,
  DRAIN_MAX,
} from "./push-close.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = 2_000_000_000_000;
const scratch = () => mkdtempSync(join(tmpdir(), "push-close-"));
const withScratch = async (fn) => {
  const dir = scratch();
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const request = (dir, name, body) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

test("a request names tags or a conversation; the conversation adds its own chat tag", () => {
  assert.deepEqual(parseCloseRequest({ tags: ["gate-g1"], at: NOW - 1000 }, NOW), { tags: ["gate-g1"], at: NOW - 1000 });
  assert.deepEqual(parseCloseRequest({ conversationId: "c1" }, NOW), { tags: ["chat-c1"], conversationId: "c1", at: NOW });
  assert.deepEqual(parseCloseRequest({ tags: ["chat-c1"], conversationId: "c1" }, NOW).tags, ["chat-c1"]);
});

test("a request with nothing usable, or that is not an object, is nothing", () => {
  for (const bad of [null, "x", 4, [], {}, { tags: ["not valid"] }, { tags: "chat-a" }, { conversationId: "no good" }]) {
    assert.equal(parseCloseRequest(bad, NOW), null, JSON.stringify(bad));
  }
});

test("a request older than the limit is dropped; a clock in the future falls back to ours", () => {
  assert.equal(parseCloseRequest({ tags: ["gate-g"], at: NOW - REQUEST_MAX_AGE_MS - 1 }, NOW), null);
  assert.equal(parseCloseRequest({ tags: ["gate-g"], at: NOW + 3_600_000 }, NOW).at, NOW);
});

test("only an https endpoint of sane size is kept as the device to leave out", () => {
  assert.equal(parseCloseRequest({ tags: ["gate-g"], exceptEndpoint: "https://push.example/abc" }, NOW).exceptEndpoint, "https://push.example/abc");
  assert.equal(parseCloseRequest({ tags: ["gate-g"], exceptEndpoint: "http://push.example/abc" }, NOW).exceptEndpoint, undefined);
  assert.equal(parseCloseRequest({ tags: ["gate-g"], exceptEndpoint: `https://x/${"a".repeat(3000)}` }, NOW).exceptEndpoint, undefined);
  assert.equal(parseCloseRequest({ tags: ["gate-g"], exceptEndpoint: { a: 1 } }, NOW).exceptEndpoint, undefined);
});

test("draining takes each file out before it acts, hands over the clean requests and leaves a young tmp file alone", async () => {
  await withScratch(async (dir) => {
    request(dir, "1-a.json", { tags: ["chat-c1"], at: NOW });
    request(dir, "2-b.json", { conversationId: "c9", exceptEndpoint: "https://push/phone" });
    request(dir, "3-c.json", "{ not json");
    request(dir, "4-d.json", { tags: ["bad tag"] });
    request(dir, "5-e.json.123.tmp", { tags: ["chat-half-written"] });
    utimesSync(join(dir, "5-e.json.123.tmp"), NOW / 1000, NOW / 1000);
    const seen = [];
    const handled = await drainCloseRequests({ dir, now: NOW, handle: async (r) => { seen.push(r); assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".json")), [], "files are gone before handle runs"); } });
    assert.equal(handled, 2);
    assert.deepEqual(seen.map((r) => r.tags), [["chat-c1"], ["chat-c9"]]);
    assert.equal(seen[1].exceptEndpoint, "https://push/phone");
    assert.deepEqual(readdirSync(dir), ["5-e.json.123.tmp"]);
  });
});

test("a tmp file the head abandoned, and anything that is not a request, is cleaned out; a young tmp stays", async () => {
  await withScratch(async (dir) => {
    request(dir, "old.json.1.tmp", "{}");
    utimesSync(join(dir, "old.json.1.tmp"), (NOW - TMP_MAX_AGE_MS - 5000) / 1000, (NOW - TMP_MAX_AGE_MS - 5000) / 1000);
    request(dir, "young.json.2.tmp", "{}");
    utimesSync(join(dir, "young.json.2.tmp"), (NOW - 1000) / 1000, (NOW - 1000) / 1000);
    request(dir, "notes.txt", "junk");
    await drainCloseRequests({ dir, now: NOW, handle: async () => {} });
    assert.deepEqual(readdirSync(dir), ["young.json.2.tmp"]);
  });
});

test("a FIFO, a symlink, a directory and an oversized file named *.json are removed without being read", async () => {
  await withScratch(async (dir) => {
    execFileSync("mkfifo", [join(dir, "0-fifo.json")]);
    const secret = join(dirname(dir), "secret-target.txt");
    writeFileSync(secret, JSON.stringify({ tags: ["chat-from-symlink"] }));
    symlinkSync(secret, join(dir, "1-link.json"));
    mkdirSync(join(dir, "2-dir.json"));
    request(dir, "3-big.json", JSON.stringify({ tags: ["chat-big"], pad: "x".repeat(REQUEST_MAX_BYTES) }));
    request(dir, "4-ok.json", { tags: ["chat-ok"], at: NOW });
    const seen = [];
    const handled = await Promise.race([
      drainCloseRequests({ dir, now: NOW, handle: async (r) => seen.push(r.tags[0]) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the drain blocked on a FIFO")), 5000)),
    ]);
    assert.equal(handled, 1);
    assert.deepEqual(seen, ["chat-ok"]);
    assert.deepEqual(readdirSync(dir), [], "everything is gone");
    assert.ok(existsSync(secret), "the symlink's target is untouched");
    rmSync(secret);
  });
});

test("a request file may name chat tags and a conversation, never a gate's or a browser question's tag", async () => {
  await withScratch(async (dir) => {
    request(dir, "1.json", { tags: ["gate-g1", "browser-ask-t1", "run-ENG-1"], at: NOW });
    request(dir, "2.json", { tags: ["gate-g2"], at: NOW });
    request(dir, "3.json", { tags: ["browser-ask-t2"], at: NOW });
    request(dir, "4.json", { tags: ["gate-g3"], conversationId: "c4", at: NOW });
    const seen = [];
    await drainCloseRequests({ dir, now: NOW, handle: async (r) => seen.push(r.tags) });
    assert.deepEqual(seen, [["run-ENG-1"], ["chat-c4"]]);
  });
});

test("two reports of the same thing in one drain are one close", async () => {
  await withScratch(async (dir) => {
    for (const n of ["1", "2", "3"]) request(dir, `${n}.json`, { tags: ["chat-c1"] });
    const seen = [];
    await drainCloseRequests({ dir, now: NOW, handle: async (r) => seen.push(r) });
    assert.equal(seen.length, 1);
  });
});

test("a flood past the limit is deleted unread and only the limit is handled", async () => {
  await withScratch(async (dir) => {
    for (let i = 0; i < DRAIN_MAX + 15; i += 1) request(dir, `${String(i).padStart(3, "0")}.json`, { tags: [`chat-c${i}`] });
    const seen = [];
    const logs = [];
    await drainCloseRequests({ dir, now: NOW, handle: async (r) => seen.push(r), log: (l) => logs.push(l) });
    assert.equal(seen.length, DRAIN_MAX);
    assert.deepEqual(readdirSync(dir), []);
    assert.match(logs.join("\n"), /15 over the limit/);
  });
});

test("a handler that throws loses only its own request", async () => {
  await withScratch(async (dir) => {
    request(dir, "1.json", { tags: ["chat-a"] });
    request(dir, "2.json", { tags: ["chat-b"] });
    const seen = [];
    const handled = await drainCloseRequests({ dir, now: NOW, log: () => {}, handle: async (r) => { if (r.tags[0] === "chat-a") throw new Error("boom"); seen.push(r.tags[0]); } });
    assert.equal(handled, 1);
    assert.deepEqual(seen, ["chat-b"]);
  });
});

test("a directory that does not exist drains nothing", async () => {
  assert.equal(await drainCloseRequests({ dir: join(tmpdir(), "no-such-push-close-dir"), handle: async () => { throw new Error("no"); } }), 0);
});

test("the closed record remembers tags and conversations, forgets the old, and survives a missing file", () => {
  const dir = scratch();
  const file = join(dir, "closed-tags.json");
  try {
    assert.deepEqual(readClosed(file), {});
    recordClosed(file, { tags: ["chat-c1"], conversationId: "c1" }, NOW, NOW);
    assert.deepEqual(readClosed(file), { "chat-c1": NOW, "conv:c1": NOW });
    recordClosed(file, { tags: ["gate-g"] }, NOW + CLOSED_KEEP_MS + 1, NOW + CLOSED_KEEP_MS + 1);
    assert.deepEqual(Object.keys(readClosed(file)), ["gate-g"]);
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the closed record is capped (newest kept) and a future time is clamped to now", () => {
  const dir = scratch();
  const file = join(dir, "closed-tags.json");
  try {
    for (let i = 0; i < CLOSED_MAX_ENTRIES + 25; i += 1) recordClosed(file, { tags: [`chat-c${i}`] }, NOW + i, NOW + i);
    const closed = readClosed(file);
    assert.equal(Object.keys(closed).length, CLOSED_MAX_ENTRIES);
    assert.ok(closed[`chat-c${CLOSED_MAX_ENTRIES + 24}`] && !closed["chat-c0"]);
    recordClosed(file, { tags: ["chat-future"] }, NOW + 10 * CLOSED_KEEP_MS, NOW + CLOSED_MAX_ENTRIES + 30);
    assert.equal(readClosed(file)["chat-future"], NOW + CLOSED_MAX_ENTRIES + 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wasClosedSince: a tag, or the payload's conversation, closed after the job was scheduled; never a gate by conversation", () => {
  const closed = { "chat-c1": NOW, "conv:c2": NOW, "conv:c3": NOW - 5 };
  assert.equal(wasClosedSince(closed, { tag: "chat-c1", conversationId: "c1" }, NOW - 1), true);
  assert.equal(wasClosedSince(closed, { tag: "chat-c1" }, NOW + 1), false, "closed before it was scheduled");
  assert.equal(wasClosedSince(closed, { tag: "run-ENG-1", conversationId: "c2" }, NOW - 1), true, "a run's note is closed by its conversation");
  assert.equal(wasClosedSince(closed, { tag: "browser-ask-t", conversationId: "c2" }, NOW - 1), true);
  assert.equal(wasClosedSince(closed, { tag: "gate-g", conversationId: "c2" }, NOW - 1), false, "a gate answers to its own tag only");
  assert.equal(wasClosedSince(closed, { tag: "chat-c3", conversationId: "c3" }, NOW), false);
  assert.equal(wasClosedSince({}, { tag: "chat-x" }, 0), false);
});

test("the pending ledger: a close finds what was pushed under its tag or conversation, once, with the devices that took it, and never a gate by conversation", () => {
  const dir = join(scratch(), "sent-tags");
  try {
    recordPending(dir, { tag: "chat-c1", conversationId: "c1", at: NOW }, ["https://p/a", "https://p/b"], NOW);
    recordPending(dir, { tag: "run-ENG-1", conversationId: "c1", at: NOW }, ["https://p/a"], NOW);
    recordPending(dir, { tag: "gate-g1", conversationId: "c1", at: NOW }, ["https://p/a"], NOW);
    recordPending(dir, { tag: "chat-c2", conversationId: "c2", at: NOW }, ["https://p/a"], NOW);
    recordPending(dir, { type: "close", tag: "chat-c9" }, ["https://p/a"], NOW);
    recordPending(dir, { text: "no tag" }, ["https://p/a"], NOW);
    recordPending(dir, { tag: "chat-nobody", at: NOW }, [], NOW);
    assert.deepEqual(takePending(dir, { conversationId: "c1", at: NOW }), [
      { tag: "chat-c1", endpoints: ["https://p/a", "https://p/b"] },
      { tag: "run-ENG-1", endpoints: ["https://p/a"] },
    ]);
    assert.deepEqual(takePending(dir, { conversationId: "c1", at: NOW }), [], "taken once");
    assert.deepEqual(takePending(dir, { tags: ["gate-g1"], at: NOW }), [{ tag: "gate-g1", endpoints: ["https://p/a"] }]);
    assert.deepEqual(takePending(dir, { tags: ["chat-c9", "chat-nope", "chat-nobody"] }), []);
    assert.deepEqual(readdirSync(dir), ["chat-c2.json"]);
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("the pending ledger: a second push under a tag keeps the later time and every device; a late delayed wave does not overwrite a newer entry", () => {
  const dir = join(scratch(), "sent-tags");
  try {
    recordPending(dir, { tag: "chat-c1", conversationId: "c1", at: NOW + 5000 }, ["https://p/desktop"], NOW + 5000);
    recordPending(dir, { tag: "chat-c1", conversationId: "c1", at: NOW }, ["https://p/phone"], NOW + 6000);
    assert.deepEqual(takePending(dir, { tags: ["chat-c1"], at: NOW }), [], "the newer message is still not closed by an older close");
    const [taken] = takePending(dir, { tags: ["chat-c1"], at: NOW + 5000 });
    assert.deepEqual(taken.endpoints.sort(), ["https://p/desktop", "https://p/phone"]);
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("the pending ledger: an old entry is forgotten, the count is capped, a missing directory is empty", () => {
  const dir = join(scratch(), "sent-tags");
  try {
    assert.deepEqual(takePending(dir, { tags: ["chat-c1"] }), []);
    recordPending(dir, { tag: "chat-old", at: NOW }, ["https://p/a"], NOW);
    recordPending(dir, { tag: "chat-new", at: NOW + PENDING_KEEP_MS + 1 }, ["https://p/a"], NOW + PENDING_KEEP_MS + 1);
    assert.deepEqual(readdirSync(dir), ["chat-new.json"]);
    for (let i = 0; i < PENDING_MAX_ENTRIES + 10; i += 1) recordPending(dir, { tag: `chat-n${i}`, at: NOW + PENDING_KEEP_MS + 10 + i }, ["https://p/a"], NOW + PENDING_KEEP_MS + 10 + i);
    assert.equal(readdirSync(dir).length, PENDING_MAX_ENTRIES);
    assert.ok(!existsSync(join(dir, "chat-n0.json")) && existsSync(join(dir, `chat-n${PENDING_MAX_ENTRIES + 9}.json`)));
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("the pending ledger: processes pushing different tags at once lose none (one file per tag)", async () => {
  const root = scratch();
  const dir = join(root, "sent-tags");
  try {
    const script = `import { recordPending } from ${JSON.stringify(join(HERE, "push-close.mjs"))};
      const [dir, who] = process.argv.slice(1);
      for (let i = 0; i < 30; i += 1) recordPending(dir, { tag: "chat-" + who + "-" + i, at: Date.now() }, ["https://p/a"]);`;
    const codes = await Promise.all(Array.from({ length: 6 }, (_, who) => new Promise((resolve) => {
      spawn(process.execPath, ["--input-type=module", "-e", script, dir, String(who)], { stdio: "ignore" }).on("close", resolve);
    })));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    assert.equal(readdirSync(dir).filter((n) => n.endsWith(".json")).length, 180);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
