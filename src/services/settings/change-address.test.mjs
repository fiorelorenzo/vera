// The file's half of changing a person's address (`settings.changeAddress`, `POST /v1/people/change-address`, LOR-1466): every slot the file keys the person
// by moves in one change, so the role and what is theirs (voices, servers, browser profiles, push routing, secrets, model grants) stay with them.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { can as realCan, canUseVoice, ownerEmail, rolesOf } from "../../tenant/capabilities.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { canReachServer, userIdOfEmail } from "../../tenant/scope.mjs";
import { makeSettings } from "./test-support.mjs";

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

const BOSS = { email: "boss@example.com", name: "Bo Boss", userId: "u-boss" };
const MANAGER = { email: "pat@example.com", name: "Pat Manager", userId: "u-pat" };
const SUE = { email: "sue@example.com", name: "Sue Support", userId: "000000000000000000000002" };
const OWNER = { email: "sam@example.com", name: "Sam Owner", userId: "000000000000000000000009" };
const NEW = "susan@example.org";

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
  - name: Operators
    capabilities: {}
    members: [ops@example.com]
    grants: [settings.read, settings.write, users.manage]
  - name: Keepers
    capabilities: {}
    members: [keep@example.com]
    grants: [settings.read, settings.write, secrets.write, users.manage]
secrets:
  sue-deploy:
    file: secrets/sue-deploy.secret
    owner: sue@example.com
    grants:
      - { person: sue@example.com }
`;

const FIRST_SENDER = '    - name: dispatch\n      tokenRef: DISPATCH_INBOX_TOKEN\n      userId: "000000000000000000000001"\n';
const SUE_SENDER = '    - name: sue\n      tokenRef: SUE_INBOX_TOKEN\n      userId: "000000000000000000000002"\n      email: sue@example.com\n';

/** The fixture with the roles above, a sender that delivers to Sue (push routing), her browser mount and a model grant that names her. */
const withPeople = (text) =>
  `${text
    .replace(FIRST_SENDER, `${FIRST_SENDER}${SUE_SENDER}`)
    .replace("  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n", "  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n  SUE_INBOX_TOKEN: sue-inbox.token\n")
    .replace("  owner: sam@example.com\n", '  owner: sam@example.com\n  ownerUserId: "000000000000000000000009"\n')
    .replace("      label: Claude\n", "      label: Claude\n      grants:\n        - { who: sue@example.com, models: ['*'] }\n")
    .replace("\nvoices:\n", `\nvoices:\n  - { id: sue-notes, label: Notes, description: Sue's own, prompt: prompts/voice/chat.md, avatar: { kind: initial, hue: homebase }, model: claude/claude-opus-5, servers: [memory], ceiling: 5000, owner: sue@example.com }\n`)
    .replace(/(  - name: browser-studio\n[\s\S]*?\n    owner: )sam@example\.com/, "$1sue@example.com")}\n${ROLES}`;

const realCapabilities = (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability);

async function setup(t, tenantText = withPeople) {
  const s = await makeSettings({ can: realCapabilities, tenantText });
  t.after(s.cleanup);
  const config = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const tenant = () => parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  // The profiles Settings made, which the broker reads as well: one for Sue and one for the owner.
  mkdirSync(s.state, { recursive: true });
  const records = join(s.state, "browser-profiles.json");
  const made = { createdAt: "2026-12-01T10:00:00.000Z", imports: [] };
  writeFileSync(records, JSON.stringify({ "sue-scratch": { owner: SUE.email, createdBy: SUE.email, ...made }, "owner-scratch": { owner: OWNER.email, createdBy: OWNER.email, ...made } }));
  return { s, config, tenant, records: () => JSON.parse(readFileSync(records, "utf8")) };
}

async function rejects(promise, { status, code, match }) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.status, status, `status ${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code);
    if (match) assert.match(err.message, match);
    return true;
  });
}

test("a renamed person keeps their role, their server, their sender and their grants: every slot moves in one change History attributes to the caller", async (t) => {
  const { s, config, tenant } = await setup(t);
  const before = tenant();
  assert.deepEqual(rolesOf(before, SUE.email).names, ["Support"]);
  assert.equal(userIdOfEmail(before, SUE.email), SUE.userId);
  const mounts = (cfg, who) => cfg.servers.filter((server) => server.owner === who).map((server) => server.name);
  assert.deepEqual(mounts(config(), SUE.email), ["browser-studio"], "the fixture has a mount that is Sue's");

  const result = await s.settings.changeAddress(MANAGER, { vouched: true, email: "Sue@Example.com", newEmail: NEW.toUpperCase() });
  assert.equal(result.unchanged, false);
  assert.deepEqual(result.userIds, [SUE.userId], "the head account the file ties to her, for the head to rename");
  assert.ok(result.job.steps.some((step) => step.spec.kind === "apply" && step.spec.roles === true), "the roster change reaches the head's roles");

  const after = config();
  const members = after.roles.find((role) => role.name === "Support").members;
  assert.deepEqual(members, [NEW, "sid@example.com"], "her place in the role, and her colleague's, in order");
  assert.deepEqual(mounts(after, NEW), ["browser-studio"]);
  assert.equal(after.voices.find((voice) => voice.id === "sue-notes").owner, NEW, "her personal voice");
  assert.deepEqual(after.inbox.senders.find((sender) => sender.name === "sue"), { name: "sue", tokenRef: "SUE_INBOX_TOKEN", userId: SUE.userId, email: NEW });
  assert.deepEqual(after.models.providers[0].grants, [{ who: NEW, models: ["*"] }]);
  assert.equal(after.secrets["sue-deploy"].owner, NEW);
  assert.deepEqual(after.secrets["sue-deploy"].grants, [{ person: NEW }]);
  assert.ok(!JSON.stringify(after).includes(SUE.email), "nothing of the file still names the old address");

  const renamed = tenant();
  assert.deepEqual(rolesOf(renamed, NEW).names, ["Support"], "the role follows the address");
  assert.equal(rolesOf(renamed, SUE.email).kind, "member", "the old address is nobody's now");
  assert.equal(canUseVoice(renamed, NEW, "sue-notes"), true, "she still talks to her own voice");
  assert.equal(canUseVoice(renamed, SUE.email, "sue-notes"), false, "and the old address no longer does");
  assert.equal(canReachServer(renamed, { email: NEW }, "browser-studio"), true, "nor does she lose her browser");
  assert.equal(userIdOfEmail(renamed, NEW), SUE.userId, "push routing: the sender that delivers to her is found by her new address");
  assert.equal(userIdOfEmail(renamed, SUE.email), null);
  assert.equal(ownerEmail(renamed), OWNER.email, "the owner did not move");

  assert.equal(git(s.dir, "log", "-1", "--format=%an|%ae").trim(), "Pat Manager|pat@example.com");
  assert.equal(git(s.dir, "log", "-1", "--format=%s").trim(), `Indirizzo cambiato: ${SUE.email} in ${NEW}`, "the subject is in the tenant's language (the fixture's is Italian)");
  assert.match(git(s.dir, "log", "-1", "--format=%B"), /Settings-Kind: access/);
  const entry = (await s.settings.history(MANAGER)).entries[0];
  assert.equal(entry.kind, "access");
  assert.equal(entry.author.email, "pat@example.com");
  const done = s.audit.list({ limit: 20 }).find((e) => e.action === "access.change_address");
  assert.equal(done?.outcome, "ok");
  assert.equal(done?.actor.email, "pat@example.com");
});

test("the browser profiles Settings made for the person move with them, and nobody else's do", async (t) => {
  const { s, records } = await setup(t);
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  const after = records();
  assert.equal(after["sue-scratch"].owner, NEW);
  assert.equal(after["sue-scratch"].createdBy, SUE.email, "who made it is history and stays");
  assert.equal(after["owner-scratch"].owner, OWNER.email);
});

test("the owner's address moves too, and the answer names the owner's head account", async (t) => {
  const { s, config, tenant } = await setup(t);
  const ownedBefore = config().servers.filter((server) => server.owner === OWNER.email).length;
  assert.ok(ownedBefore > 0);
  const result = await s.settings.changeAddress(BOSS, { vouched: true, email: OWNER.email, newEmail: "samuel@example.org" });
  assert.deepEqual(result.userIds, [OWNER.userId]);
  assert.equal(config().access.owner, "samuel@example.org");
  assert.equal(ownerEmail(tenant()), "samuel@example.org");
  assert.equal(config().access.ownerUserId, OWNER.userId, "the id is the person's and does not move");
  assert.equal(config().servers.filter((server) => server.owner === "samuel@example.org").length, ownedBefore, "the owner's browser mounts followed");
});

test("an address the file already names for someone else is refused in words and nothing is written", async (t) => {
  const { s, records } = await setup(t);
  const head = await s.store.head();
  const profiles = JSON.stringify(records());
  // A colleague's address (a role's member), the owner's, and the other way round.
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "sid@example.com" }), { status: 409, code: "taken" });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: OWNER.email }), { status: 409, code: "taken" });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: "sid@example.com", newEmail: SUE.email }), { status: 409, code: "taken" });
  assert.equal(await s.store.head(), head, "no commit");
  assert.equal(JSON.stringify(records()), profiles, "no record moved");
  const refused = s.audit.list({ limit: 20 }).filter((e) => e.action === "access.change_address");
  assert.equal(refused.length, 3);
  assert.ok(refused.every((e) => e.outcome === "refused"));
});

test("an address nobody is listed under, the same address and a bad one are refused", async (t) => {
  const { s } = await setup(t);
  const head = await s.store.head();
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: "nobody@example.com", newEmail: NEW }), { status: 409, code: "not_listed" });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: SUE.email.toUpperCase() }), { status: 422, code: "same_address" });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "not an address" }), { status: 400 });
  await rejects(s.settings.changeAddress(MANAGER, {}), { status: 400 });
  assert.equal(await s.store.head(), head);
});

test("asking again once the file has moved changes nothing and still names the head accounts, so the head can finish its half", async (t) => {
  const { s } = await setup(t);
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  const head = await s.store.head();
  const again = await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.userIds, [SUE.userId]);
  assert.equal(await s.store.head(), head, "no second commit");
});

test("only someone who manages users changes an address, the owner's only an administrator, and nobody's who holds more than the caller", async (t) => {
  const { s, config } = await setup(t);
  const before = await s.store.head();
  await rejects(s.settings.changeAddress(SUE, { vouched: true, email: "sid@example.com", newEmail: NEW }), { status: 403, match: /users\.manage/ });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: OWNER.email, newEmail: NEW }), { status: 403, match: /owner/ });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: BOSS.email, newEmail: NEW }), { status: 403, match: /more than you/ });
  assert.equal(await s.store.head(), before, "nothing was written by any refusal");
  assert.ok(config().roles.some((role) => role.members.includes(BOSS.email)));
  // An administrator may move another administrator and the manager.
  await s.settings.changeAddress(BOSS, { vouched: true, email: MANAGER.email, newEmail: "patricia@example.org" });
  assert.ok(config().roles.some((role) => role.members.includes("patricia@example.org")));
});

test("the change that moves an address is not undone from History: the head's half would stay", async (t) => {
  // Nothing of Sue's own (a voice, a server or a key) moves here, so the entry is an ordinary one that an administrator may try to undo.
  const { s } = await setup(t, (text) => withPeople(text).replace(/(  - name: browser-studio\n[\s\S]*?\n    owner: )sue@example\.com/, "$1sam@example.com").replace(/secrets:\n {2}sue-deploy:[\s\S]*$/, "").replace(", owner: sue@example.com }", " }"));
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  const entry = (await s.settings.history(MANAGER)).entries[0];
  await rejects(s.settings.undo(BOSS, { commit: entry.id }), { status: 409, match: /change the address back/ });
});

test("a change that moves what is the person's own is the author's to read and undo, as every change to a person's own things is", async (t) => {
  const { s } = await setup(t);
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  const entry = (await s.settings.history(BOSS)).entries[0];
  assert.equal(entry.personal, true);
  await rejects(s.settings.undo(BOSS, { commit: entry.id }), { status: 403 });
});

test("the account the installation's own syncs sign in with keeps its address: it is written in a login file on the host", async (t) => {
  const { s, config } = await setup(t);
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", "librechat-login"), `email: ${OWNER.email}\npass: not-a-real-password\n`);
  const head = await s.store.head();
  await rejects(s.settings.changeAddress(BOSS, { vouched: true, email: OWNER.email, newEmail: "samuel@example.org" }), { status: 409, code: "sync_account" });
  assert.equal(await s.store.head(), head);
  assert.equal(config().access.owner, OWNER.email);
  // Anyone else's address is free to move.
  await s.settings.changeAddress(BOSS, { vouched: true, email: SUE.email, newEmail: NEW });
});

test("an email-only installation signs its syncs in as the owner: the owner's address is refused as sync_account in the dry run and in the change, whoever asks and however it is vouched, and nothing is written", async (t) => {
  const { s, config, records } = await setup(t);
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", "librechat-login"), `email: ${OWNER.email}\npass: not-a-real-password\n`);
  const head = await s.store.head();
  const profiles = JSON.stringify(records());
  const audited = () => s.audit.list({ limit: 50 }).filter((e) => e.action === "access.change_address").length;
  for (const vouched of [true, false]) {
    for (const dryRun of [true, false]) {
      await rejects(s.settings.changeAddress(BOSS, { vouched, dryRun, email: OWNER.email, newEmail: "samuel@example.org" }), { status: 409, code: "sync_account" });
    }
  }
  assert.equal(await s.store.head(), head, "no commit");
  assert.equal(JSON.stringify(records()), profiles, "no record moved");
  assert.equal(config().access.owner, OWNER.email);
  assert.ok(audited() >= 4, "every refusal is on the audit trail");
});

test("a dry run judges the change as it would and writes nothing", async (t) => {
  const { s, records } = await setup(t);
  const head = await s.store.head();
  const profiles = JSON.stringify(records());
  const fresh = await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW, dryRun: true });
  assert.deepEqual(fresh, { dryRun: true, unchanged: false, userIds: [SUE.userId] });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "sid@example.com", dryRun: true }), { status: 409, code: "taken" });
  await rejects(s.settings.changeAddress(SUE, { vouched: true, email: "sid@example.com", newEmail: NEW, dryRun: true }), { status: 403 });
  assert.equal(await s.store.head(), head);
  assert.equal(JSON.stringify(records()), profiles, "no record moved by a dry run");
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW });
  assert.deepEqual(await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW, dryRun: true }), { dryRun: true, unchanged: true, userIds: [SUE.userId] }, "once moved, a repeat is a no-op that still names the account");
});

test("the address of the account the syncs sign in with is not a place to move to either", async (t) => {
  const { s } = await setup(t);
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", "librechat-login"), "email: vera-sync@example.test\npass: not-a-real-password\n");
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "vera-sync@example.test", dryRun: true }), { status: 409, code: "taken" });
});

test("an address the tenant schema would refuse is refused before anything else, and a dry-run refusal is audited", async (t) => {
  const { s } = await setup(t);
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "susan@localhost", dryRun: true }), { status: 400 });
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "sid@example.com", dryRun: true }), { status: 409, code: "taken" });
  const entries = s.audit.list({ limit: 20 }).filter((e) => e.action === "access.change_address");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, "refused");
  assert.equal(entries[0].detail.code, "taken");
});

test("the new address stays in the History subject however long the old one is", async (t) => {
  const { s } = await setup(t);
  await s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: "a-very-long-address-that-fills-the-subject-line-by-itself@example.org" });
  const subject = git(s.dir, "log", "-1", "--format=%s").trim();
  assert.ok(subject.length <= 100);
  assert.match(subject, /fills-the-subject-line-by-itself@example\.org$/);
});

test("the browser records are given back when our commit did not happen, and stay when it did and something after it failed", async (t) => {
  const { s, records, config } = await setup(t);
  const commit = s.store.commit;
  s.store.commit = async () => {
    throw new Error("the repository refused");
  };
  await assert.rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW }), /repository refused/);
  assert.equal(records()["sue-scratch"].owner, SUE.email, "no commit: the record went back");
  assert.ok(JSON.stringify(config()).includes(SUE.email));
  s.store.commit = commit;

  const enqueue = s.jobs.enqueue;
  s.jobs.enqueue = () => {
    throw new Error("the queue is down");
  };
  await assert.rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: SUE.email, newEmail: NEW }), /queue is down/);
  assert.equal(records()["sue-scratch"].owner, NEW, "the file moved, so the record stays with it");
  assert.ok(!JSON.stringify(config()).includes(SUE.email));
  s.jobs.enqueue = enqueue;
});

test("a refused dry run is audited with who it was about and where to", async (t) => {
  const { s } = await setup(t);
  await rejects(s.settings.changeAddress(MANAGER, { vouched: true, email: OWNER.email, newEmail: NEW, dryRun: true }), { status: 403 });
  const entry = s.audit.list({ limit: 20 }).find((e) => e.action === "access.change_address");
  assert.equal(entry.outcome, "denied");
  assert.equal(entry.target, OWNER.email);
  assert.deepEqual([entry.detail.from, entry.detail.to], [OWNER.email, NEW]);
});

test("moving what is a person's own to an address no account of theirs holds takes more than users.manage unless the head vouches", async (t) => {
  const { s } = await setup(t);
  const OPS = { email: "ops@example.com", name: "Op Erator", userId: "u-ops" };
  const KEEP = { email: "keep@example.com", name: "Kee Per", userId: "u-keep" };
  const ask = (who, email, vouched = false) => s.settings.changeAddress(who, { email, newEmail: NEW, dryRun: true, ...(vouched ? { vouched: true } : {}) });
  // Sue owns a voice, a server and a key; Sid owns nothing. Nothing said means not vouched: it fails closed.
  await rejects(ask(MANAGER, SUE.email), { status: 403, code: "forbidden", match: /settings\.write and secrets\.write/ });
  await rejects(ask(OPS, SUE.email), { status: 403, code: "forbidden" });
  assert.equal((await ask(KEEP, SUE.email)).dryRun, true, "who writes settings and keys may");
  assert.equal((await ask(BOSS, SUE.email)).dryRun, true, "so may an administrator");
  assert.equal((await ask(MANAGER, SUE.email, true)).dryRun, true, "a move the head vouches for needs users.manage alone");
  assert.equal((await ask(MANAGER, "sid@example.com")).dryRun, true, "a person who owns nothing needs users.manage alone");
  const refused = s.audit.list({ limit: 30 }).filter((e) => e.action === "access.change_address" && e.outcome === "denied");
  assert.equal(refused.length, 2);
});
