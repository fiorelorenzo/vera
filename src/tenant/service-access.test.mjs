import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../secrets/identity-key.mjs";
import { serviceAccess } from "./service-access.mjs";

const KEY = "s".repeat(64);
const multi = { access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } }, roles: [] };
const as = (uid, email, aud = "pages") => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud }, KEY) });

function withKey(t) {
  const dir = mkdtempSync(join(tmpdir(), "service-access-"));
  writeFileSync(join(dir, "identity.key"), `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = join(dir, "identity.key");
  t.after(() => {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(dir, { recursive: true, force: true });
  });
}

test("a service with no tenant refuses every request: no tenant, no identity, no operator", () => {
  const saved = [process.env.ASSISTANT_TENANT_DIR, process.env.ASSISTANT_TENANT];
  delete process.env.ASSISTANT_TENANT_DIR;
  delete process.env.ASSISTANT_TENANT;
  try {
    const access = serviceAccess({ aud: "pages" });
    assert.equal(access.authorize({}).status, 401);
    assert.equal(access.operator().ok, false);
  } finally {
    if (saved[0] !== undefined) process.env.ASSISTANT_TENANT_DIR = saved[0];
    if (saved[1] !== undefined) process.env.ASSISTANT_TENANT = saved[1];
  }
});

test("the person comes from the signed header, a record with no stamp is the owner's, a stamped one its user's", (t) => {
  withKey(t);
  const access = serviceAccess({ aud: "pages", tenant: multi, tenantId: "t" });
  const owner = access.authorize(as("uOwner", "owner@example.com")).caller;
  const sam = access.authorize(as("uSam", "sam@example.com")).caller;
  assert.equal(access.owns({}, owner), true);
  assert.equal(access.owns({}, sam), false);
  assert.equal(access.owns({ userId: "uSam" }, sam), true);
  assert.equal(access.owns({ userId: "uSam" }, owner), false, "the owner does not read another person's records");
  assert.deepEqual(access.stamp(sam), { userId: "uSam" });
  assert.deepEqual(access.stamp(owner), { userId: "uOwner" });
});

test("no identity is a 401, another audience or a forged key is a 401", (t) => {
  withKey(t);
  const access = serviceAccess({ aud: "pages", tenant: multi, tenantId: "t" });
  assert.equal(access.authorize({}).status, 401);
  assert.equal(access.authorize(as("uSam", "sam@example.com", "artifacts")).status, 401);
  assert.equal(access.authorize({ [IDENTITY_HEADER]: signIdentity({ uid: "uSam", email: "sam@example.com", aud: "pages" }, "z".repeat(64)) }).status, 401);
});

test("a tenant that is read afresh shows an access change without a restart", (t) => {
  withKey(t);
  let current = { access: { owner: "owner@example.com" }, roles: [] };
  const access = serviceAccess({ aud: "pages", tenant: () => current, tenantId: "t" });
  assert.equal(access.authorize(as("uSam", "sam@example.com")).caller.isOwner, false);
  current = { access: { owner: "sam@example.com" }, roles: [] };
  assert.equal(access.authorize(as("uSam", "sam@example.com")).caller.isOwner, true);
});

test("the operator caller is the owner with the owner's head id and refused with no owner", () => {
  const access = serviceAccess({ aud: "artifacts", tenant: multi, tenantId: "t" });
  const who = access.operator();
  assert.deepEqual(who.caller, { userId: "uOwner", email: "owner@example.com", isOwner: true, via: "operator" });
  assert.equal(access.owns({}, who.caller), true);
  assert.equal(access.owns({ userId: "uOwner" }, who.caller), true);
  assert.equal(access.owns({ userId: "uSam" }, who.caller), false);
  assert.equal(serviceAccess({ aud: "artifacts", tenant: { roles: [] }, tenantId: "t" }).operator().ok, false);
});
