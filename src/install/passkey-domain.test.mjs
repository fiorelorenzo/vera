import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPasskeyDomain, passkeyDomainFile, rememberPasskeyDomain } from "./passkey-domain.mjs";

const tenant = (domain, passkeys = true) => ({ domain, auth: { kind: "email-only", passkeys } });
const dirs = () => {
  const stateDir = mkdtempSync(join(tmpdir(), "passkeys-state-"));
  const credentialDir = mkdtempSync(join(tmpdir(), "passkeys-creds-"));
  writeFileSync(join(credentialDir, "librechat-login"), "email: vera-sync@old.example.com\npass: secret-enough\n");
  return { stateDir, credentialDir };
};
const head = (count) => async (url) => {
  const body = String(url).endsWith("/api/tenant/people/passkeys") ? { count } : { token: `x.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.y`, user: {} };
  return new Response(JSON.stringify(body), { status: 200, headers: { "set-cookie": "refreshToken=r" } });
};

test("a new domain is refused with the reason while passkeys exist, and while the head cannot say", async () => {
  const at = dirs();
  rememberPasskeyDomain(tenant("old.example.com"), at.stateDir);
  await assert.rejects(assertPasskeyDomain(tenant("new.example.com"), { ...at, fetchImpl: head(2) }), /cannot change from old\.example\.com to new\.example\.com: 2 passkeys are bound/);
  await assert.rejects(assertPasskeyDomain(tenant("new.example.com"), { ...at, fetchImpl: async () => { throw new Error("down"); } }), /could not say whether any exist/);
  // Turning passkeys off first changes nothing: they are still stored.
  rememberPasskeyDomain(tenant("old.example.com", false), at.stateDir);
  await assert.rejects(assertPasskeyDomain(tenant("new.example.com", false), { ...at, fetchImpl: head(1) }), /1 passkey is bound/);
});

test("the domain is free with no passkey stored, unchanged, or never used for one", async () => {
  const at = dirs();
  const unreachable = async () => { throw new Error("must not be asked"); };
  await assertPasskeyDomain(tenant("new.example.com"), { ...at, fetchImpl: unreachable });
  rememberPasskeyDomain(tenant("old.example.com"), at.stateDir);
  await assertPasskeyDomain(tenant("old.example.com"), { ...at, fetchImpl: unreachable });
  await assertPasskeyDomain(tenant("new.example.com"), { ...at, fetchImpl: head(0) });
  rememberPasskeyDomain(tenant("new.example.com"), at.stateDir);
  assert.equal(readFileSync(passkeyDomainFile(at.stateDir), "utf8"), "new.example.com\n");
  rememberPasskeyDomain(tenant("other.example.com", false), at.stateDir);
  assert.equal(existsSync(passkeyDomainFile(at.stateDir)), false);
});
