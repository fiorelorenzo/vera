// Which endings of a handoff reach the phone, through the real `requestHandoff` and its poller against a fake browser front and a
// push service that only counts: one that ends while something still waits for it is told once; one the person closed with an answer,
// and their own control of a browser running out, are not.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USERS, writeBrowserSecret, writeTenant } from "../../shared/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

const home = mkdtempSync(join(tmpdir(), "handoff-push-"));
const front = await startFakeFront({ profile: "personal" });
const listening = async (handler) => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
};
const health = await listening((_, res) => res.end(JSON.stringify({ ok: true })));
const posted = [];
const inbox = await listening((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    posted.push(JSON.parse(body));
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ messageId: "m", conversationId: "c" }));
  });
});
let pushes = 0;
const pushService = await listening((req, res) => {
  req.resume();
  req.on("end", () => {
    pushes += 1;
    res.writeHead(201).end();
  });
});

writeTenant(join(home, "tenant"), { browserPorts: { personal: front.port, studio: 59394 } });
writeBrowserSecret(join(home, "clients"));
mkdirSync(join(home, "clients", "homebase"), { recursive: true });
writeFileSync(join(home, "clients", "homebase", "librechat-inbox.token"), "t\n");
const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
writeFileSync(join(home, "vapid.json"), JSON.stringify({ publicKey: "test", subject: "mailto:owner@example.com", privateKeyJwk: vapid.privateKey.export({ format: "jwk" }) }));
const device = createECDH("prime256v1");
device.generateKeys();
writeFileSync(
  join(home, "push.json"),
  JSON.stringify([{ endpoint: `http://127.0.0.1:${pushService.address().port}/phone`, keys: { p256dh: device.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") }, userId: USERS.owner.uid, deviceId: "phone", kind: "mobile" }]),
);
Object.assign(process.env, {
  HOME: home,
  VERA_TENANT_DIR: join(home, "tenant"),
  VERA_CLIENTS_DIR: join(home, "clients"),
  ESCALATION_PORT: String(health.address().port),
  ESCALATION_GATES_DIR: join(home, "gates"),
  LIBRECHAT_INBOX_URL: `http://127.0.0.1:${inbox.address().port}/api/tenant/inbox`,
  LIBRECHAT_PUSH_FILE: join(home, "push.json"),
  LIBRECHAT_VAPID_FILE: join(home, "vapid.json"),
});
const handoff = await import("./handoff.mjs");
const { served } = await import("./served.mjs");

after(async () => {
  await front.close();
  health.close();
  inbox.close();
  pushService.close();
  rmSync(home, { recursive: true, force: true });
});

const conversationId = "0b1c2d3e-0000-4000-8000-123456789abc";
/** Opens a handoff, ends it with `end` and resolves with how many pushes that made, once its line is in the chat. */
async function ending(over, end = async () => {}) {
  const before = { pushes, posted: posted.length };
  const granted = await handoff.requestHandoff({ userId: USERS.owner.uid, profile: "personal", reason: "password needed", requestedBy: "vera", conversationId, ...over });
  assert.equal(granted.granted, true, granted.reason);
  await end(granted);
  await granted.outcome;
  assert.ok(posted.length > before.posted, "the chat keeps its line");
  return pushes - before.pushes;
}

test("a handoff that runs out while something waits for it is pushed once; the person's own control running out is not", async () => {
  assert.equal(await ending({ timeoutMs: 1 }), 1);
  assert.equal(await ending({ timeoutMs: 1, requestedBy: "person" }), 0);
});

test("a handoff the person closed with an answer is not pushed", async () => {
  assert.equal(await ending({}, ({ gateId }) => served().gateBroker.resolve({ gateId, resolution: "done" })), 0);
});

test("a reason over 90 characters is refused with the limit, and the steps are kept for the panel", async () => {
  const long = await handoff.requestHandoff({ userId: USERS.owner.uid, profile: "personal", reason: "x".repeat(91), requestedBy: "vera" });
  assert.equal(long.granted, false);
  assert.match(long.reason, /91 caratteri.*massimo 90/);
  assert.equal((await handoff.requestHandoff({ userId: USERS.owner.uid, profile: "personal", reason: "log in", steps: ["a", ""], requestedBy: "vera" })).granted, false);

  const steps = ["Open the console", "Type the password", "Type the code", "Press Done"];
  const granted = await handoff.requestHandoff({ userId: USERS.owner.uid, profile: "personal", reason: "AWS sign-in: password and MFA code", steps, requestedBy: "vera" });
  assert.deepEqual([granted.granted, handoff.currentHandoffs()[0].steps], [true, steps]);
  assert.deepEqual(await handoff.handoffNoticeOf(granted.gateId), { label: "Main", reason: "AWS sign-in: password and MFA code" });
  await handoff.endHandoff({ profile: "personal" });
  await granted.outcome;
});
