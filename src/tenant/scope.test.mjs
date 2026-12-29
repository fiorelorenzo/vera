import { test } from "node:test";
import assert from "node:assert/strict";
import { IDENTITY_HEADER, signIdentity } from "../secrets/identity.mjs";
import { authorize, callerFromHeaders, callerOf, canReachServer, ownerOf, ownsRecord, serverOwner, stampOf } from "./scope.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";

const KEYS = testIdentity("t");
const KEY = KEYS.head;
const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const OWNER = { uid: "u-owner", email: "owner@example.com" };
const SAM = { uid: "u-sam", email: "sam@example.com" };
const head = (who) => ({ [IDENTITY_HEADER]: signIdentity(who, KEY, { now: NOW }) });

const multi = {
  access: { owner: "owner@example.com", member: { grants: [], voices: ["*"], connectors: ["*"] } },
  roles: [{ name: "sales", members: ["sam@example.com"], grants: ["browser.use"], voices: ["*"], connectors: ["crm"] }],
  servers: [
    { name: "browser-owner", owner: "owner@example.com" },
    { name: "browser-sam", owner: "sam@example.com" },
    { name: "crm" },
    { name: "tracker" },
  ],
};
const ctx = (tenant) => ({ tenant, key: readServiceIdentityKey("t"), now: NOW });

test("a bad identity is refused, never silently ignored", () => {
  const tampered = { [IDENTITY_HEADER]: `${head(SAM)[IDENTITY_HEADER]}x` };
  assert.equal(callerFromHeaders(tampered, ctx(multi)).ok, false);
  assert.equal(callerFromHeaders(tampered, ctx(multi)).status, 401);
});

test("no identity is a 401, a valid one names the user, only the owner's email is the owner", () => {
  const none = callerFromHeaders({}, ctx(multi));
  assert.equal(none.ok, false);
  assert.equal(none.status, 401);
  const owner = callerFromHeaders(head(OWNER), ctx(multi));
  assert.deepEqual({ userId: owner.caller.userId, isOwner: owner.caller.isOwner }, { userId: "u-owner", isOwner: true });
  const sam = callerFromHeaders(head(SAM), ctx(multi));
  assert.deepEqual({ userId: sam.caller.userId, isOwner: sam.caller.isOwner }, { userId: "u-sam", isOwner: false });
  assert.equal(callerFromHeaders(head(SAM), { ...ctx(multi), key: { ...ctx(multi).key, keys: new Map() } }).status, 401, "another key signs nothing");
});

test("somebody outside the installation is their account: no roster, owned server or capability answers to their address", () => {
  const key = readServiceIdentityKey("t");
  // Listed as sales and as a server's owner: what an address opens to a member opens nothing to them.
  const headers = head({ ...SAM, outside: true, aud: "crm" });
  assert.equal(callerFromHeaders(headers, ctx(multi)).ok, false, "a door that did not ask for them refuses");
  const { caller } = callerFromHeaders(headers, { tenant: multi, key, outsiders: true, now: NOW });
  assert.deepEqual(caller, { userId: SAM.uid, address: SAM.email, outside: true, isOwner: false, via: "identity" });
  assert.equal(canReachServer(multi, caller, "browser-sam"), false);
  assert.equal(canReachServer(multi, caller, "crm"), false);
  assert.equal(authorize(headers, { tenant: multi, key, outsiders: true, now: NOW }, "browser.use").status, 403);
});

test("authorize adds the capability check: a member is a 403 on dispatch, a sales user is not", () => {
  const stranger = { uid: "u-x", email: "x@example.com" };
  assert.equal(authorize(head(stranger), ctx(multi), "browser.use").status, 403);
  assert.equal(authorize(head(SAM), ctx(multi), "browser.use").ok, true);
  assert.equal(authorize(head(SAM), ctx(multi), "settings.read").status, 403);
  assert.equal(authorize(head(OWNER), ctx(multi), "settings.read").ok, true);
  assert.equal(authorize({}, ctx(multi), "browser.use").status, 401, "no identity is checked before the capability");
  assert.equal(authorize({}, ctx({ access: { owner: "owner@example.com" }, roles: [] }), "browser.use").status, 401, "no identity is a 401 whatever the tenant");
});

test("a record belongs to its user; an unstamped one to nobody", () => {
  const owner = callerOf(multi, { userId: "u-owner", email: "owner@example.com" });
  const sam = callerOf(multi, { userId: "u-sam", email: "sam@example.com" });
  assert.equal(ownsRecord(sam, "u-sam"), true);
  assert.equal(ownsRecord(sam, "u-owner"), false);
  assert.equal(ownsRecord(owner, "u-sam"), false, "an administrator does not read another person's records");
  for (const nobody of [null, undefined, ""]) assert.equal(ownsRecord(owner, nobody), false, "a record with no stamp is nobody's, the owner's included");
  assert.throws(() => ownsRecord(multi, sam, "u-sam"), TypeError, "the older shape is refused loudly, not answered false");
  assert.deepEqual(stampOf(sam), { userId: "u-sam" });
  assert.throws(() => stampOf({ userId: "" }), /needs the person/, "nothing is created for a caller with no id");
  assert.deepEqual(ownerOf("u-sam"), { kind: "person", id: "u-sam" });
  assert.equal(ownerOf(undefined), null);
});

test("a server with an owner is that user's alone; a shared one follows the role's connectors", () => {
  const sam = callerOf(multi, { userId: "u-sam", email: "sam@example.com" });
  const owner = callerOf(multi, { userId: "u-owner", email: "owner@example.com" });
  assert.equal(serverOwner(multi, "browser-sam"), "sam@example.com");
  assert.equal(serverOwner(multi, "crm"), null);
  assert.equal(canReachServer(multi, sam, "browser-sam"), true);
  assert.equal(canReachServer(multi, sam, "browser-owner"), false);
  assert.equal(canReachServer(multi, owner, "browser-sam"), false, "not even the administrator reaches another person's Chrome");
  assert.equal(canReachServer(multi, sam, "crm"), true);
  assert.equal(canReachServer(multi, sam, "tracker"), false, "the sales role lists crm only");
});

test("what a team gives adds a shared connector a team may still be given, and nothing else", () => {
  const tenant = {
    ...multi,
    features: { teams: true },
    servers: [...multi.servers, { name: "mail", hosted: { kind: "google-workspace" } }, { name: "desktop", auth: { ref: "WORKSPACE_API_KEY" } }],
  };
  const given = ["tracker", "browser-owner", "mail", "desktop", "gone"];
  const sam = callerOf(tenant, { userId: "u-sam", email: "sam@example.com", signer: "head", connectors: given });
  assert.deepEqual(
    given.filter((name) => canReachServer(tenant, sam, name)),
    ["tracker"],
    "not a connector with an owner, one with an account of its own, a service, or one the file no longer has",
  );
  assert.equal(canReachServer({ ...tenant, features: {} }, sam, "tracker"), false, "nothing where the installation has no teams");
  const without = callerOf(tenant, { userId: "u-sam", email: "sam@example.com", signer: "head" });
  assert.equal(canReachServer(tenant, without, "tracker"), false);
});

test("the owner's user id is the explicit one, else null (no inbox-sender inference); a record with no stamp is for nobody", async () => {
  const { ownerUserIdOf, recipientOf } = await import("./scope.mjs");
  assert.equal(ownerUserIdOf({ access: { ownerUserId: "u-owner" }, inbox: { senders: [{ userId: "u-other" }] } }), "u-owner");
  assert.equal(ownerUserIdOf({ access: {}, inbox: { senders: [{ userId: "u-1" }, { userId: "u-1" }] } }), null, "a sole inbox sender is not the owner");
  assert.equal(ownerUserIdOf({ access: {} }), null);
  const tenant = { access: { ownerUserId: "u-owner", owner: "owner@example.com" } };
  assert.equal(recipientOf(null), null);
  assert.equal(recipientOf("u-sam"), "u-sam");
  // The owner is recognised by id as well as by email, so an email change does not lock them out of their own records.
  assert.equal(callerOf(tenant, { userId: "u-owner", email: "renamed@example.com" }).isOwner, true);
  assert.equal(callerOf(tenant, { userId: "u-sam", email: "sam@example.com" }).isOwner, false);
});
