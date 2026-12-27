// The push of a reply that ended (LOR-1861), with the chat's own routing and close ledger: who is told for each way a person can be
// looking or not, what the two lines say, and that a chat whose screen is handed over is not told twice.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";
import { useInboxTenant } from "../../shared/multi-user.fixture.mjs";
import { TEXT_MAX, TITLE_MAX } from "../notify/notifications.mjs";
import { testIdentity } from "../../secrets/identity.fixture.mjs";

const { createChatReplyRoute } = await import("./chat-reply-route.mjs");

let dir;
let say;
const NOW = 2_000_000_000_000;
const CALLER = { userId: undefined };
const subs = [
  { endpoint: "https://push/mac", keys: {}, deviceId: "mac", kind: "desktop" },
  { endpoint: "https://push/phone", keys: {}, deviceId: "phone", kind: "mobile" },
];
const both = ["https://push/mac", "https://push/phone"];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "chat-reply-"));
  useInboxTenant(dir);
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "subscriptions.json");
  process.env.LIBRECHAT_PRESENCE_FILE = join(dir, "presence.json");
  say = await import("../notify/librechat-say.mjs");
  const { loadTenant } = await import("../../tenant/tenant.mjs");
  const { tenantDir } = await import("../../tenant/tenant-dir.mjs");
  const { ownerUserIdOf } = await import("../../tenant/scope.mjs");
  CALLER.userId = ownerUserIdOf(loadTenant(tenantDir()));
});
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  writeFileSync(process.env.LIBRECHAT_PUSH_FILE, JSON.stringify(subs.map((sub) => ({ ...sub, userId: CALLER.userId }))));
  rmSync(join(dir, "closed-tags.json"), { force: true });
  rmSync(join(dir, "sent-tags"), { recursive: true, force: true });
  presence({});
});

const presence = (record) => writeFileSync(process.env.LIBRECHAT_PRESENCE_FILE, JSON.stringify(record));
const active = (deviceId, kind) => ({ [deviceId]: { kind, active: true, at: NOW - 5_000, userId: CALLER.userId } });
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The route over the real sender, with the network and the delayed wave's process replaced. */
function harness({ handedOver = () => false, locale = "en" } = {}) {
  const sent = [];
  const jobs = [];
  const send = async (subscription, payload) => {
    sent.push({ endpoint: subscription.endpoint, ...payload });
    return { ok: true, gone: false, status: 201, detail: "" };
  };
  const pushed = [];
  const route = createChatReplyRoute({
    push: (payload, to) => {
      const done = say.pushToSubscribers(payload, { ...to, now: NOW, send, schedule: (job) => jobs.push(job) });
      pushed.push(done);
      return done;
    },
    handedOver,
    locale: () => locale,
  });
  const ended = async (reply) => {
    const answer = await route.ended({ conversationId: "convo-1", title: "Demo with Marta", parts: [{ type: "text", text: "Marta proposes Thursday at 3. You are free." }], ...reply }, CALLER);
    await settled();
    await Promise.all(pushed);
    return answer;
  };
  /** The delayed wave, run after its wait with the presence of that moment. */
  const later = () => Promise.all(jobs.map((job) => say.escalate(job, { now: () => NOW, sleep: async () => {}, send })));
  return { ended, later, sent, jobs };
}

test("nobody looking: every device gets the chat's title and first line once, under the chat's own tag", async () => {
  const { ended, sent } = harness();

  await ended({ parts: [{ type: "text", text: "I'll check." }, { type: "tool_call", tool_call: { name: "search_mail" } }, { type: "text", text: "**Marta** proposes Thursday at 3.\n\nYou are free." }] });

  assert.deepEqual(sent.map((s) => s.endpoint).sort(), both);
  assert.equal(sent[0].from, "Demo with Marta");
  assert.equal(sent[0].text, "Marta proposes Thursday at 3.");
  assert.equal(sent[0].tag, "chat-convo-1");
  assert.equal(sent[0].path, "/c/convo-1");
});

test("looking at that chat on a desktop: nothing now, and the phone is never sent what the page reported seen", async () => {
  presence(active("mac", "desktop"));
  const { ended, later, sent } = harness();

  await ended({});
  await say.closeNotifications({ conversationId: "convo-1", userId: CALLER.userId, at: NOW + 1_500 }, { now: NOW + 1_500, send: async () => assert.fail("nothing was pushed, so there is nothing to close") });
  presence({});
  await later();

  assert.deepEqual(sent, []);
});

test("looking at another chat: the phone is told only once the person has left the desktop", async () => {
  presence(active("mac", "desktop"));
  const stays = harness();
  await stays.ended({});
  await stays.later();
  assert.deepEqual(stays.sent, []);

  const leaves = harness();
  await leaves.ended({});
  presence({});
  await leaves.later();
  assert.deepEqual(leaves.sent.map((s) => s.endpoint), ["https://push/phone"]);
});

test("looking at Vera on the phone: nothing anywhere", async () => {
  presence(active("phone", "mobile"));
  const { ended, sent, jobs } = harness();

  await ended({});

  assert.deepEqual(sent, []);
  assert.deepEqual(jobs, []);
});

test("two devices, one notification per chat: the next reply replaces it and opening the chat closes it on both", async () => {
  const { ended, sent } = harness();

  await ended({});
  await ended({ parts: [{ type: "text", text: "Moved to Friday." }] });
  assert.deepEqual([...new Set(sent.map((s) => s.tag))], ["chat-convo-1"]);

  const closed = [];
  await say.closeNotifications({ conversationId: "convo-1", userId: CALLER.userId, at: NOW + 1_000 }, { now: NOW + 1_000, send: async (s, payload) => (closed.push({ endpoint: s.endpoint, tags: payload.tags }), { ok: true, gone: false, status: 201, detail: "" }) });
  assert.deepEqual(closed.map((c) => c.endpoint).sort(), both);
  assert.deepEqual(closed[0].tags, ["chat-convo-1"]);
});

test("a turn that stopped on an error says so, in the person's language", async () => {
  const english = harness();
  await english.ended({ failed: true, parts: undefined });
  assert.equal(english.sent[0].text, "Answer interrupted. Run it again.");
  assert.equal(english.sent[0].from, "Demo with Marta");

  const italian = harness({ locale: "it-IT" });
  await italian.ended({ failed: true, parts: undefined });
  assert.equal(italian.sent[0].text, "Risposta interrotta. Da rilanciare.");
});

test("a chat with no title and an answer with no text still say what happened", async () => {
  const { ended, sent } = harness();

  await ended({ title: null, parts: [{ type: "tool_call", tool_call: { name: "present" } }], language: "it" });

  assert.equal(sent[0].from, "Nuova chat");
  assert.equal(sent[0].text, "La risposta è pronta.");
});

test("a temporary chat says only that the answer is ready, whatever words it is handed", async () => {
  const { ended, sent } = harness();

  await ended({ temporary: true, language: "it" });

  assert.equal(sent[0].from, "Chat temporanea");
  assert.equal(sent[0].text, "La risposta è pronta.");
});

test("a long title and a long first line are cut at a word within the limits", async () => {
  const { ended, sent } = harness();

  await ended({ title: "Quarterly planning ".repeat(6), parts: [{ type: "text", text: "word ".repeat(60) }] });

  assert.ok(sent[0].from.length <= TITLE_MAX && sent[0].from.endsWith("planning…"), sent[0].from);
  assert.ok(sent[0].text.length <= TEXT_MAX && sent[0].text.endsWith("word…"), sent[0].text);
});

test("a turn that handed the screen to the person is announced by the handoff alone, unless it broke; a later turn is announced", async () => {
  const { ended, sent } = harness({ handedOver: (id, since) => id === "convo-1" && since <= NOW });

  assert.deepEqual(await ended({ startedAt: NOW - 1_000 }), { ok: true, pushed: false });
  assert.deepEqual(sent, []);

  await ended({ failed: true, parts: undefined });
  assert.equal(sent.length, 2);
  await ended({ startedAt: NOW + 1_000 });
  assert.equal(sent.length, 4);
});

test("a request that names no chat or no person sends nothing", async () => {
  const route = createChatReplyRoute({ push: () => assert.fail("pushed"), handedOver: () => false, locale: () => "en" });

  assert.equal((await route.ended({ conversationId: "a/b" }, { userId: "u" })).ok, false);
  assert.equal((await route.ended({ conversationId: "convo-1" }, { userId: null })).ok, false);
});

test("the service takes a report from the head's key and a signed person, one with no browser access included, never from a page", async (t) => {
  const here = dirname(fileURLToPath(import.meta.url));
  const yaml = createRequire(join(here, "..", "..", "..", "package.json"))("yaml");
  const home = mkdtempSync(join(tmpdir(), "chat-reply-server-"));
  const tenant = yaml.parse(readFileSync(join(here, "..", "..", "tenant", "tenant.example.yaml"), "utf8"));
  tenant.access = { owner: "owner@example.com" };
  mkdirSync(join(home, "tenant"));
  writeFileSync(join(home, "tenant", "tenant.yaml"), yaml.stringify(tenant));
  const key = "c".repeat(64);
  const KEYS = testIdentity("example");
  const identityKey = KEYS.head;
  writeFileSync(join(home, "browser-gate.key"), `${key}\n`, { mode: 0o600 });
  const { child, base } = await startListeningServer({ script: join(here, "server.mjs"), portEnv: "ESCALATION_PORT", env: { HOME: home, VERA_TENANT_DIR: join(home, "tenant"), VERA_TENANT: "t", BROWSER_GATE_KEY_FILE: join(home, "browser-gate.key"), ...KEYS.env } });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  const identity = signIdentity({ uid: "u2", email: "member@example.com", aud: "escalation" }, identityKey);
  const post = async (headers) => {
    const response = await fetch(`${base}/chat-reply/ended`, { method: "POST", headers: { "content-type": "application/json", "x-browser-gate-key": key, ...headers }, body: JSON.stringify({ conversationId: "convo-1", title: "Demo" }) });
    return { status: response.status, body: await response.json() };
  };

  assert.deepEqual(await post({ [IDENTITY_HEADER]: identity }), { status: 200, body: { ok: true, pushed: true } });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ [IDENTITY_HEADER]: identity, origin: "https://page.example" })).status, 403);
});
