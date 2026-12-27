// Two profiles handed over at once, driven through the real `requestHandoff`, reaper, browser guard and `/health` rows against two
// fake browser fronts: each has its own record, gate, push path and control state, each closes on its own, and a handoff whose
// browser is gone (or whose question was answered with nobody waiting) is closed by the reaper.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBrowserSecret, writeTenant } from "../../shared/multi-user.fixture.mjs";
import { checkOpenHandoffs } from "../../cli/lib/doctor-handoffs.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";

const home = mkdtempSync(join(tmpdir(), "handoff-several-"));
const fronts = { personal: await startFakeFront({ profile: "personal" }), studio: await startFakeFront({ profile: "studio" }) };
const health = createServer((_, res) => res.end(JSON.stringify({ ok: true })));
await new Promise((r) => health.listen(0, "127.0.0.1", r));
const posted = [];
const inbox = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    posted.push(JSON.parse(body));
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ messageId: "m", conversationId: "c" }));
  });
});
await new Promise((r) => inbox.listen(0, "127.0.0.1", r));
writeTenant(join(home, "tenant"), { browserPorts: { personal: fronts.personal.port, studio: fronts.studio.port } });
writeBrowserSecret(join(home, "clients"));
mkdirSync(join(home, "clients", "homebase"), { recursive: true });
writeFileSync(join(home, "clients", "homebase", "librechat-inbox.token"), "t\n");
Object.assign(process.env, { HOME: home, VERA_TENANT_DIR: join(home, "tenant"), VERA_CLIENTS_DIR: join(home, "clients"), ESCALATION_PORT: String(health.address().port), ESCALATION_GATES_DIR: join(home, "gates"), LIBRECHAT_INBOX_URL: `http://127.0.0.1:${inbox.address().port}/api/tenant/inbox`, LIBRECHAT_PUSH_FILE: join(home, "push.json") });
const handoff = await import("./handoff.mjs");
const { served } = await import("./served.mjs");
const { browserControl } = await import("./handoff-control.mjs");
const { gateBroker } = served();

test.after(async () => {
  await Promise.all(Object.values(fronts).map((f) => f.close()));
  health.close();
  inbox.close();
  rmSync(home, { recursive: true, force: true });
});
test.afterEach(async () => {
  for (const { profile, requestedBy } of handoff.currentHandoffs()) await handoff.endHandoff({ profile, requester: requestedBy });
});

const ask = async (profile, over = {}) => {
  const granted = await handoff.requestHandoff({ userId: "u-owner", profile, reason: "log in", requestedBy: "vera", ...over });
  assert.equal(granted.granted, true, granted.reason);
  granted.outcome.catch(() => {});
  return granted;
};
const open = () => handoff.currentHandoffs().map((h) => h.profile).sort();
const ports = { personal: 9391, studio: 9394 };
const mayClick = async (profile) =>
  (await browserControl({ payload: { cdpPort: ports[profile], tool: "click", mutating: true }, profiles: { list: async () => ({ profiles: Object.entries(ports).map(([name, port]) => ({ name, cdpUrl: `http://127.0.0.1:${port}` })) }) }, text: handoff.tenantText() })).code ?? "allowed";
const row = () =>
  checkOpenHandoffs({ features: { escalation: true } }, async () => ({ ok: true, json: async () => ({ openHandoffs: handoff.listOpenHandoffs() }) }));

test("two profiles are handed over together, each with its own push, and a second on one of them is refused", async () => {
  const first = await ask("personal");
  const second = await ask("studio");
  assert.deepEqual(open(), ["personal", "studio"]);
  assert.equal(handoff.handoffPathFor({ id: first.gateId }), "/c/new?browser=personal&control=1", "the second did not take the first one's push away");
  assert.equal(handoff.handoffPathFor({ id: second.gateId }), "/c/new?browser=studio&control=1");
  assert.equal((await handoff.requestHandoff({ userId: "u-owner", profile: "personal", reason: "again", requestedBy: "vera" })).granted, false);
  assert.deepEqual([await mayClick("personal"), await mayClick("studio")], ["HUMAN_HAS_CONTROL", "HUMAN_HAS_CONTROL"]);
  assert.match((await row()).reason, /^2 open: /);
  assert.equal(handoff.openHandoffHolds(60_000).length, 2);

  assert.deepEqual(await handoff.endHandoff({ profile: "personal" }), { closed: true, profile: "personal" });
  assert.deepEqual(open(), ["studio"]);
  assert.equal(await mayClick("studio"), "HUMAN_HAS_CONTROL");
  assert.notEqual(await mayClick("personal"), "HUMAN_HAS_CONTROL");
  assert.equal(fronts.studio.isOpen(), true, "the other screen stays");
});

test("a deadline reaps only the handoff it belongs to", async () => {
  await ask("personal", { timeoutMs: 60_000 });
  await ask("studio", { timeoutMs: 600_000 });
  const reaped = await handoff.reapHandoffs({ now: Date.now() + 120_000 });
  assert.deepEqual(reaped.map((r) => r.profile), ["personal"]);
  assert.deepEqual(open(), ["studio"]);
});

test("a handoff ends when its screen is shut or its browser stops, after a grace and not on one bad probe", async () => {
  const conversationId = "0b1c2d3e-0000-4000-8000-123456789abc";
  const first = await ask("personal", { conversationId });
  await ask("studio");
  const state = { personal: "open", studio: "open" };
  const profiles = { screenState: async ({ profile }) => state[profile], handoffEnd: async () => {} };
  const t0 = Date.now();
  const tick = async (after) => (await handoff.reapHandoffs({ profiles, now: t0 + after })).map((r) => r.profile);
  state.personal = "stopped";
  assert.deepEqual(await tick(0), []);
  state.personal = "open";
  assert.deepEqual(await tick(11_000), [], "a probe that failed once is not a stopped browser");
  state.personal = "stopped";
  assert.deepEqual(await tick(12_000), []);
  assert.deepEqual(await tick(23_000), ["personal"]);
  assert.equal(handoff.handoffRecordFor("personal").status, "interrupted");
  assert.equal((await gateBroker.list({ gateId: first.gateId })).gates[0].status, "resolved", "its question leaves the phone's list");
  assert.equal(posted.at(-1)?.conversationId, conversationId, "the conversation that asked is told");
  assert.match(posted.at(-1).text, /personal/);
  assert.deepEqual(open(), ["studio"]);
});

test("the real adapter reports a shut screen and a stopped browser", async () => {
  const { browserProfiles } = served();
  await ask("personal");
  assert.equal(await browserProfiles.screenState({ profile: "personal" }), "open");
  await browserProfiles.handoffEnd({ profile: "personal" });
  assert.equal(await browserProfiles.screenState({ profile: "personal" }), "closed");
  const gone = await startFakeFront({ profile: "studio" });
  await gone.close();
  await fronts.studio.close();
  assert.equal(await browserProfiles.screenState({ profile: "studio" }), "stopped");
  fronts.studio = gone;
});

test("an answered question nobody is waiting on closes its handoff", async () => {
  const granted = await ask("personal");
  await gateBroker.resolve({ gateId: granted.gateId, resolution: "done" });
  const t0 = Date.now();
  // A poller in the process that asked sees the answer within its own tick; this is the case it is gone.
  assert.deepEqual(await handoff.reapHandoffs({ now: t0 }), []);
  assert.deepEqual((await handoff.reapHandoffs({ now: t0 + 11_000 })).map((r) => r.why), ["its question was answered"]);
  assert.equal(handoff.openHandoffOn("personal"), null);
});
