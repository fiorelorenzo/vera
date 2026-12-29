import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, useInboxTenant } from "../../shared/multi-user.fixture.mjs";

/** Whose pushes these are: the installation's one person. */
const ME = USERS.owner.uid;

// The endpoint, token and subscription list are read at import, so they are pointed at a mock
// inbox and an empty state directory before the module loads: nothing here can touch the live
// chat or the live push subscription list.
let server;
let dir;
let received = [];
let say;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "say-test-"));
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      received.push({ bytes: raw.length, ...JSON.parse(raw) });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ messageId: "m", conversationId: "c" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.LIBRECHAT_INBOX_URL = `http://127.0.0.1:${server.address().port}/api/tenant/inbox`;
  useInboxTenant(dir);
  process.env.LIBRECHAT_PUSH_FILE = join(dir, "no-subscriptions.json");
  const real = await import("./librechat-say.mjs");
  say = (args, deps) => real.say({ userId: ME, ...args }, deps);
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a long report reaches the chat whole, paragraphs and code fences intact", async () => {
  received = [];
  const report = Array.from({ length: 300 }, (_, i) => `Riga ${i}\n\n\`\`\`\nmodulo_${i} "ok"\n\`\`\``).join("\n\n");
  await say({ text: report, from: "task-a", conversationId: "conv-1" });
  assert.equal(received.length, 1);
  assert.equal(received[0].text, report);
});

test("a preview the caller gives is what the toast and the push show; without one it is the message reduced to plain text", async () => {
  received = [];
  await say({ text: "**Titolo** della nota\n\nCorpo", from: "task-a", conversationId: "conv-1", preview: "Prima la risposta" });
  await say({ text: "**Titolo** della nota\n\nCorpo", from: "task-a", conversationId: "conv-1" });
  assert.equal(received[0].preview, "Prima la risposta");
  assert.equal(received[0].text, "**Titolo** della nota\n\nCorpo", "the message itself is untouched");
  assert.equal(received[1].preview, "Titolo della nota\nCorpo");
});

test("a message past the inbox body limit is cut on a word, marked, and still fits the body", async () => {
  received = [];
  await say({ text: "parola ".repeat(80_000), from: "task-a", conversationId: "conv-1" });
  assert.equal(received.length, 1);
  assert.ok(received[0].bytes <= 256 * 1024, `body was ${received[0].bytes} bytes`);
  assert.ok(received[0].text.endsWith(" [...]"));
  assert.match(received[0].text.slice(0, -" [...]".length), /parola$/);
  assert.equal(received[0].conversationId, "conv-1");
});

test("a push with nothing written sends the head a notice to toast and no message, and needs its conversation", async () => {
  received = [];
  const result = await say({ from: "Schedules", conversationId: "conv-1", notification: { from: "Brief", text: "Three stories" }, write: false });
  assert.deepEqual(received.map(({ bytes: _bytes, ...body }) => body), [{ notice: true, conversationId: "conv-1", from: "Schedules", preview: "Brief: Three stories" }]);
  assert.equal(result.conversationId, "conv-1");
  await assert.rejects(say({ notification: { from: "Brief", text: "x" }, write: false }), /needs its conversation/);
});

test("pushTitle: the persona's name, else the phrasebook's word in the tenant's language, else English", async () => {
  const { pushTitle } = await import("./librechat-say.mjs");
  assert.equal(pushTitle({ persona: { name: "Aria" }, locale: "it-IT" }), "Aria");
  assert.equal(pushTitle({ locale: { default: "it-IT", supported: ["it-IT"] } }), "Assistente");
  assert.equal(pushTitle({ locale: { default: "en-US", supported: ["en-US"] } }), "Vera");
  assert.equal(pushTitle(null), "Vera");
});
