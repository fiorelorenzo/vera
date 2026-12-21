// A guest invited, extended or ended is told to History as one audit entry (`settings.recordGuestEvent`, `POST /v1/guests/event`, LOR-1475): made as the caller, with the
// address, the days and the date, and nothing that opens anything. The head's half (the account, the record, the sessions) is `api/server/services/__tests__/tenantGuests.spec.js`.
import test from "node:test";
import assert from "node:assert/strict";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";

const HOST = { email: "hana@example.com", name: "Hana Host", userId: "u-hana" };
const MANAGER = { email: "pat@example.com", name: "Pat Manager", userId: "u-pat" };
const SUE = { email: "sue@example.com", name: "Sue Support", userId: "u-sue" };

const ROLES = `
roles:
  - name: Hosts
    capabilities: {}
    members: [hana@example.com]
    grants: [sharing, sharing.guests]
  - name: People managers
    capabilities: {}
    members: [pat@example.com]
    grants: [settings.read, users.manage]
  - name: Support
    capabilities: {}
    members: [sue@example.com]
    grants: [settings.read]
`;

const withRoles = (text) => `${text}\n${ROLES}`;
const realCapabilities = (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability);

async function setup(t) {
  const s = await makeSettings({ can: realCapabilities, tenantText: withRoles });
  t.after(s.cleanup);
  return s;
}

const entries = (s) => s.audit.list({ limit: 50 });

test("a guest event is one audit entry made as the caller, with the address, the days and the date and nothing else", async (t) => {
  const s = await setup(t);
  const done = await s.settings.recordGuestEvent(HOST, { action: "invite", email: "Gwen@Outside.test", days: 30, scope: ["chats", "other"], expiresAt: "2027-01-20T10:00:00Z", by: "nobody", link: "https://x/invite#secret" });
  assert.deepEqual(done, { recorded: true });
  const entry = entries(s).find((e) => e.action === "guest.invite");
  assert.equal(entry.target, "gwen@outside.test");
  assert.equal(entry.actor.email, HOST.email);
  assert.equal(entry.outcome, "ok");
  assert.deepEqual(entry.detail, { days: 30, scope: ["chats"], expiresAt: "2027-01-20T10:00:00.000Z" });
  assert.doesNotMatch(JSON.stringify(entry), /secret|invite#/);
});

test("the person who manages people records an extension or an ending of anyone's guest; a person who holds neither is refused and the refusal is recorded", async (t) => {
  const s = await setup(t);
  await s.settings.recordGuestEvent(MANAGER, { action: "extend", email: "gwen@outside.test", days: 10, expiresAt: "2027-02-01T00:00:00Z" });
  await s.settings.recordGuestEvent(MANAGER, { action: "end", email: "gwen@outside.test", by: "administrator" });
  assert.deepEqual(entries(s).filter((e) => e.action.startsWith("guest.")).map((e) => [e.action, e.outcome, e.detail.by ?? null]).sort(), [["guest.end", "ok", "administrator"], ["guest.extend", "ok", null]]);
  await assert.rejects(s.settings.recordGuestEvent(SUE, { action: "end", email: "gwen@outside.test" }), (err) => err.status === 403);
  assert.ok(entries(s).some((e) => e.action === "guest.event" && e.outcome === "denied"));
});

test("a person who only invites guests cannot tell History of an extension or of an administrator's ending, whatever they send", async (t) => {
  const s = await setup(t);
  for (const body of [
    { action: "extend", email: "gwen@outside.test", days: 5 },
    { action: "end", email: "gwen@outside.test" },
    { action: "end", email: "gwen@outside.test", by: "administrator" },
    { action: "end", email: "gwen@outside.test", by: "departure" },
    { action: "end", email: "gwen@outside.test", by: "expiry" },
  ]) {
    await assert.rejects(s.settings.recordGuestEvent(HOST, body), (err) => err.status === 403, JSON.stringify(body));
  }
  assert.deepEqual(entries(s).filter((e) => e.action === "guest.extend" || e.action === "guest.end"), []);
  assert.equal(entries(s).filter((e) => e.action === "guest.event" && e.outcome === "denied").length, 5);
});

test("a person ends their own guest and History records it, even when their role no longer holds sharing.guests", async (t) => {
  const s = await setup(t);
  // Sue holds neither sharing.guests nor users.manage: the head let her end the guest she invited earlier, and tells so.
  assert.deepEqual(await s.settings.recordGuestEvent(SUE, { action: "end", email: "gwen@outside.test", by: "inviter" }), { recorded: true });
  const entry = entries(s).find((e) => e.action === "guest.end");
  assert.equal(entry.actor.email, SUE.email);
  assert.deepEqual(entry.detail, { by: "inviter" });
  // and it is still the only thing she may tell: an invitation or an extension is refused
  await assert.rejects(s.settings.recordGuestEvent(SUE, { action: "invite", email: "gus@outside.test" }), (err) => err.status === 403);
  await assert.rejects(s.settings.recordGuestEvent(SUE, { action: "extend", email: "gwen@outside.test", days: 3 }), (err) => err.status === 403);
});

test("an event that names no known action or no address is refused and records nothing", async (t) => {
  const s = await setup(t);
  const before = entries(s).length;
  for (const body of [{ action: "delete", email: "gwen@outside.test" }, { action: "end", email: "not an address" }, {}]) {
    await assert.rejects(s.settings.recordGuestEvent(MANAGER, body), (err) => err.status === 400);
  }
  assert.equal(entries(s).length, before);
});
