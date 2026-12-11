import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HEADER, signIdentity } from "./identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "./identity-key.mjs";
import { createAuthorizer, readServiceIdentityKey } from "./identity-service.mjs";

const KEY = "s".repeat(64);
const tenant = { access: { owner: "owner@example.com", member: { grants: [] } }, roles: [] };

test("a service reads the key per request and authorizes against its own audience", () => {
  const dir = mkdtempSync(join(tmpdir(), "identity-service-"));
  const file = join(dir, "identity.key");
  process.env[IDENTITY_KEY_FILE_ENV] = file;
  try {
    const authorize = createAuthorizer({ tenant, tenantId: "t", aud: "dispatch" });
    const header = { [IDENTITY_HEADER]: signIdentity({ uid: "u1", email: "owner@example.com", aud: "dispatch" }, KEY) };
    assert.equal(readServiceIdentityKey("t"), null);
    assert.equal(authorize(header, "dispatch.use").status, 401, "no key file: every identified request is refused");
    writeFileSync(file, `${KEY}\n`);
    assert.equal(authorize(header, "dispatch.use").ok, true, "the key is picked up without a restart");
    const wrong = { [IDENTITY_HEADER]: signIdentity({ uid: "u1", email: "owner@example.com", aud: "escalation" }, KEY) };
    assert.equal(authorize(wrong, "dispatch.use").status, 401);
  } finally {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(dir, { recursive: true, force: true });
  }
});
