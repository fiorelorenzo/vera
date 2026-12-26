import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "./identity.mjs";
import { IDENTITY_KEY_FILE_ENV, KEYRING_FILE_ENV, keyringFile } from "./identity-key.mjs";
import { createAuthorizer, readServiceIdentityKey } from "./identity-service.mjs";
import { sharedIdentity, testIdentity } from "./identity.fixture.mjs";

const tenant = { access: { owner: "owner@example.com", member: { grants: [] } }, roles: [] };
const owner = { uid: "u1", email: "owner@example.com", aud: "dispatch" };

test("a service reads the keyring per request and authorizes against its own audience and tenant", () => {
  const home = mkdtempSync(join(tmpdir(), "identity-service-"));
  process.env[KEYRING_FILE_ENV] = keyringFile("t", home);
  try {
    const authorize = createAuthorizer({ tenant, tenantId: "t", aud: "dispatch" });
    assert.equal(readServiceIdentityKey("t"), null);
    const keys = testIdentity("t", { home });
    const header = (value) => ({ [IDENTITY_HEADER]: value });
    assert.equal(authorize(header(signIdentity(owner, keys.head)), "browser.use").ok, true, "the keys are picked up without a restart");
    assert.equal(authorize(header(signIdentity({ ...owner, aud: "escalation" }, keys.head)), "browser.use").status, 401);
    assert.equal(authorize(header(signIdentity(owner, { ...keys.head, tenant: "u" })), "browser.use").status, 401);
  } finally {
    delete process.env[KEYRING_FILE_ENV];
    rmSync(home, { recursive: true, force: true });
  }
});

test("a service given the old secret takes it only while the keyring accepts it", () => {
  const home = mkdtempSync(join(tmpdir(), "identity-service-"));
  const keys = testIdentity("t", { home, upgraded: true, release: "r1", now: 0 });
  Object.assign(process.env, keys.env);
  try {
    const authorize = createAuthorizer({ tenant, tenantId: "t", aud: "dispatch" });
    const old = { [IDENTITY_HEADER]: sharedIdentity(owner, keys.shared) };
    assert.equal(authorize(old).ok, false, "its time, counted from the update, is up");
    testIdentity("t", { home, upgraded: true, release: "r1" });
    assert.equal(authorize(old).ok, true);
    testIdentity("t", { home, release: "r2" });
    assert.equal(authorize(old).ok, false, "a newer release was rendered");
    testIdentity("t", { home, upgraded: true, release: "r2" });
    process.env[IDENTITY_KEY_FILE_ENV] = join(home, "absent");
    assert.equal(authorize(old).ok, false, "a service that is not given the secret");
  } finally {
    delete process.env[KEYRING_FILE_ENV];
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(home, { recursive: true, force: true });
  }
});
