// The file's half of ending a person's access (`settings.endAccess`, `POST /v1/people/end-access`, LOR-1465): the address leaves every role and the inbox
// senders as one change made as the caller, with a subject that says what it is, so History names who did it. The head's half (sessions, the mark on the
// account) is the head's own spec (`api/server/services/__tests__/tenantEndAccess.spec.js`).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

const BOSS = { email: "boss@example.com", name: "Bo Boss", userId: "u-boss" };
const MANAGER = { email: "pat@example.com", name: "Pat Manager", userId: "u-pat" };
const SUE = { email: "sue@example.com", name: "Sue Support", userId: "u-sue" };
const SAM = { email: "sam@example.com", name: "Sam Owner", userId: "u-sam" };

const ROLES = `
roles:
  - name: Administrators
    admin: true
    capabilities: {}
    members: [boss@example.com]
  - name: People managers
    capabilities: {}
    members: [pat@example.com]
    grants: [settings.read, users.manage]
  - name: Support
    capabilities: {}
    members: [sue@example.com, sid@example.com]
    grants: [settings.read]
`;

const FIRST_SENDER = '    - name: dispatch\n      tokenRef: DISPATCH_INBOX_TOKEN\n      userId: "000000000000000000000001"\n';
const SUE_SENDER = '    - name: sue\n      tokenRef: SUE_INBOX_TOKEN\n      userId: "000000000000000000000002"\n      email: sue@example.com\n';

/** The fixture with the roles above and a second inbox sender that delivers to Sue. */
const withPeople = (text) => `${text.replace(FIRST_SENDER, `${FIRST_SENDER}${SUE_SENDER}`).replace("  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n", "  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n  SUE_INBOX_TOKEN: sue-inbox.token\n")}\n${ROLES}`;

const realCapabilities = (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability);

async function setup(t, tenantText = withPeople) {
  const s = await makeSettings({ can: realCapabilities, tenantText });
  t.after(s.cleanup);
  const config = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  return { s, config };
}

async function rejects(promise, { status, match }) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.status, status, `status ${err.status}: ${err.message}`);
    if (match) assert.match(err.message, match);
    return true;
  });
}

test("ending a person's access takes the address out of every role and the inbox, as one change History attributes to the caller", async (t) => {
  const { s, config } = await setup(t);
  assert.ok(config().inbox.senders.some((sender) => sender.email === "sue@example.com"), "the fixture delivers to Sue");
  const result = await s.settings.endAccess(MANAGER, { email: "Sue@Example.com" });
  assert.equal(result.unchanged, false);
  assert.ok(result.job.steps.some((step) => step.spec.kind === "apply" && step.spec.class === "sync" && step.spec.roles === true), "the roster change reaches the head's roles: the person is demoted there too");

  const after = config();
  assert.deepEqual(after.roles.find((role) => role.name === "Support").members, ["sid@example.com"], "only Sue left; her colleague stayed");
  assert.deepEqual(after.inbox.senders.map((sender) => sender.name), ["dispatch"], "the sender that delivered to Sue is gone, the other stayed");

  assert.equal(git(s.dir, "log", "-1", "--format=%an|%ae").trim(), "Pat Manager|pat@example.com");
  assert.equal(git(s.dir, "log", "-1", "--format=%s").trim(), "Accesso terminato: sue@example.com", "the subject is in the tenant's language (the fixture's is Italian)");
  assert.match(git(s.dir, "log", "-1", "--format=%B"), /Settings-Kind: access/);

  const entry = (await s.settings.history(MANAGER)).entries[0];
  assert.equal(entry.kind, "access");
  assert.equal(entry.author.email, "pat@example.com", "History names who did it");
  const done = s.audit.list({ limit: 20 }).find((e) => e.action === "access.end");
  assert.equal(done?.outcome, "ok");
  assert.equal(done?.actor.email, "pat@example.com");
});

test("asking again after the file no longer lists the person changes nothing", async (t) => {
  const { s } = await setup(t);
  await s.settings.endAccess(MANAGER, { email: SUE.email });
  const head = await s.store.head();
  const again = await s.settings.endAccess(MANAGER, { email: SUE.email });
  assert.equal(again.unchanged, true);
  assert.equal(await s.store.head(), head, "no second commit");
});

test("the owner, oneself and anyone who holds more than the caller are refused, and so is a caller who does not manage users", async (t) => {
  const { s, config } = await setup(t);
  const before = await s.store.head();
  await rejects(s.settings.endAccess(MANAGER, { email: SAM.email }), { status: 403, match: /owner/ });
  await rejects(s.settings.endAccess(MANAGER, { email: MANAGER.email }), { status: 403, match: /your own/ });
  await rejects(s.settings.endAccess(MANAGER, { email: BOSS.email }), { status: 403, match: /more than you/ });
  await rejects(s.settings.endAccess(SUE, { email: "sid@example.com" }), { status: 403, match: /users\.manage/ });
  await rejects(s.settings.endAccess(MANAGER, { email: "not an address" }), { status: 400 });
  assert.equal(await s.store.head(), before, "nothing was written by any refusal");
  assert.ok(config().roles.some((role) => role.members.includes("boss@example.com")));
  // An administrator may end an administrator's access, and is still refused for the owner.
  await s.settings.endAccess(BOSS, { email: MANAGER.email });
  await rejects(s.settings.endAccess(BOSS, { email: SAM.email }), { status: 403, match: /owner/ });
});

test("the change that ends access is not undone from History: the head's half would stay", async (t) => {
  const { s } = await setup(t);
  await s.settings.endAccess(MANAGER, { email: SUE.email });
  const entry = (await s.settings.history(MANAGER)).entries[0];
  await rejects(s.settings.undo(BOSS, { commit: entry.id }), { status: 409, match: /add the person again/ });
});

test("when the person's sender is the last one, it stays without their address and delivers to the owner", async (t) => {
  const { s, config } = await setup(t, (text) => withPeople(text).replace(FIRST_SENDER, "").replace("  owner: sam@example.com\n", "  owner: sam@example.com\n  ownerUserId: \"000000000000000000000009\"\n"));
  assert.deepEqual(config().inbox.senders.map((sender) => sender.name), ["sue"]);
  const result = await s.settings.endAccess(MANAGER, { email: SUE.email });
  assert.equal(result.unchanged, false);
  assert.deepEqual(config().inbox.senders.map((sender) => [sender.name, sender.email, sender.userId]), [["sue", undefined, "000000000000000000000009"]], "no longer routes into the ended account");
  assert.ok(!config().roles.some((role) => role.members.includes(SUE.email)));
});

test("when the person's sender is the last one and the owner has no recorded id, it is refused in words and nothing is written", async (t) => {
  const { s } = await setup(t, (text) => withPeople(text).replace(FIRST_SENDER, ""));
  const before = await s.store.head();
  await assert.rejects(s.settings.endAccess(MANAGER, { email: SUE.email }), (err) => err.code === "last_sender" && err.status === 409 && /add another inbox sender/.test(err.message));
  assert.equal(await s.store.head(), before);
});
