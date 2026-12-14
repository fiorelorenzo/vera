import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_SKEW_SEC, IDENTITY_HEADER, MAX_TTL_SEC, signIdentity, verifyIdentity } from "./identity.mjs";
import { ensureIdentityKey, identityKeyFile, readIdentityKey } from "./identity-key.mjs";

const KEY = "k".repeat(64);
const OTHER = "o".repeat(64);
const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const WHO = { uid: "65f0c0ffee0123456789abcd", email: "Ada@Example.com" };

test("a signed identity verifies to the user id and the lowercased email, and the header name is fixed", () => {
  assert.equal(IDENTITY_HEADER, "x-vera-identity");
  const value = signIdentity(WHO, KEY, { now: NOW });
  const checked = verifyIdentity(value, KEY, { now: NOW + 1000 });
  assert.equal(checked.ok, true);
  assert.deepEqual({ userId: checked.identity.userId, email: checked.identity.email }, { userId: WHO.uid, email: "ada@example.com" });
});

test("a wrong key, an edited claim and an edited signature are all refused", () => {
  const value = signIdentity(WHO, KEY, { now: NOW });
  assert.equal(verifyIdentity(value, OTHER, { now: NOW }).ok, false);
  const [v, body, sig] = value.split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, uid: "someone-else" })).toString("base64url");
  assert.equal(verifyIdentity(`${v}.${forged}.${sig}`, KEY, { now: NOW }).reason, "bad signature");
  assert.equal(verifyIdentity(`${v}.${body}.${sig.slice(0, -2)}AA`, KEY, { now: NOW }).ok, false);
  assert.equal(verifyIdentity(`v2.${body}.${sig}`, KEY, { now: NOW }).reason, "malformed identity");
});

test("an expired identity and one from the future are refused; the skew window is honoured", () => {
  const value = signIdentity(WHO, KEY, { now: NOW, ttlSec: 60 });
  assert.equal(verifyIdentity(value, KEY, { now: NOW + 61_000 }).reason, "identity expired");
  assert.equal(verifyIdentity(value, KEY, { now: NOW - (CLOCK_SKEW_SEC + 5) * 1000 }).reason, "identity from the future");
  assert.equal(verifyIdentity(value, KEY, { now: NOW - (CLOCK_SKEW_SEC - 5) * 1000 }).ok, true);
});

test("a lifetime over the ceiling cannot be signed, and one forged with the real key is still refused", () => {
  assert.throws(() => signIdentity(WHO, KEY, { now: NOW, ttlSec: MAX_TTL_SEC + 1 }), /lives 1 to/);
  // Someone holding the key could mint a long-lived value; a verifier still refuses it.
  const body = `v1.${Buffer.from(JSON.stringify({ uid: WHO.uid, email: "ada@example.com", iat: NOW / 1000, exp: NOW / 1000 + 86_400 })).toString("base64url")}`;
  const sig = createHmac("sha256", KEY).update(body).digest("base64url");
  assert.equal(verifyIdentity(`${body}.${sig}`, KEY, { now: NOW }).reason, "malformed identity");
});

test("a missing, repeated, oversized or malformed header and a missing key refuse and never throw", () => {
  const value = signIdentity(WHO, KEY, { now: NOW });
  assert.equal(verifyIdentity(undefined, KEY, { now: NOW }).ok, false);
  assert.equal(verifyIdentity([value, value], KEY, { now: NOW }).ok, false);
  assert.equal(verifyIdentity("x".repeat(5000), KEY, { now: NOW }).reason, "identity too long");
  assert.equal(verifyIdentity("a.b", KEY, { now: NOW }).reason, "malformed identity");
  assert.equal(verifyIdentity(value, null, { now: NOW }).reason, "no identity key");
  assert.equal(verifyIdentity(value, "short", { now: NOW }).reason, "no identity key");
});

test("an identity minted for one service is refused by another", () => {
  const forDispatch = signIdentity({ ...WHO, aud: "dispatch" }, KEY, { now: NOW });
  assert.equal(verifyIdentity(forDispatch, KEY, { now: NOW, aud: "dispatch" }).ok, true);
  assert.equal(verifyIdentity(forDispatch, KEY, { now: NOW, aud: "escalation" }).reason, "identity for another service");
});

test("an identity with no usable uid or email cannot be signed", () => {
  assert.throws(() => signIdentity({ uid: "", email: "a@b.co" }, KEY), /uid/);
  assert.throws(() => signIdentity({ uid: "a b", email: "a@b.co" }, KEY), /uid/);
  assert.throws(() => signIdentity({ uid: "u1", email: "not-an-email" }, KEY), /email/);
  assert.throws(() => signIdentity(WHO, "short"), /identity key/);
});

test("the identity key file is created once at 0600 under the config home, never replaced, and read back", () => {
  const dir = mkdtempSync(join(tmpdir(), "identity-key-"));
  try {
    const file = identityKeyFile("t", dir);
    assert.equal(file, join(dir, "identity", "t.key"));
    assert.equal(readIdentityKey(file), null);
    const first = ensureIdentityKey("t", { file });
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "identity")).mode & 0o777, 0o700);
    assert.equal(ensureIdentityKey("t", { file }), first, "a second render keeps the key");
    assert.equal(readIdentityKey(file), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that holds no key is never overwritten, and concurrent creators agree on one key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "identity-key-"));
  try {
    const file = identityKeyFile("t", dir);
    mkdirSync(join(dir, "identity"), { recursive: true });
    writeFileSync(file, "short\n");
    assert.throws(() => ensureIdentityKey("t", { file }), /holds no identity key/);
    assert.equal(readFileSync(file, "utf8"), "short\n", "left as it was");
    rmSync(file);
    const keys = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => ensureIdentityKey("t", { file }))));
    assert.equal(new Set(keys).size, 1);
    assert.equal(readIdentityKey(file), keys[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a verifier that names an audience refuses a value that names none", () => {
  const bare = signIdentity(WHO, KEY, { now: NOW });
  assert.equal(verifyIdentity(bare, KEY, { now: NOW, aud: "dispatch" }).reason, "identity for another service");
  assert.equal(verifyIdentity(bare, KEY, { now: NOW }).ok, true, "a verifier with no audience takes any");
});

test("a voice claim is signed, verified and validated; an edited one is refused", () => {
  const value = signIdentity({ ...WHO, voice: "elia" }, KEY, { now: NOW });
  assert.equal(verifyIdentity(value, KEY, { now: NOW }).identity.voice, "elia");
  assert.equal("voice" in verifyIdentity(signIdentity(WHO, KEY, { now: NOW }), KEY, { now: NOW }).identity, false);
  assert.throws(() => signIdentity({ ...WHO, voice: "../x" }, KEY, { now: NOW }), /voice/);
  const [v, body, sig] = value.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), voice: "lucia" })).toString("base64url");
  assert.equal(verifyIdentity(`${v}.${forged}.${sig}`, KEY, { now: NOW }).reason, "bad signature");
});
