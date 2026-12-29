import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_SKEW_SEC, CODE_READ_TTL_SEC, IDENTITY_HEADER, MAX_TTL_SEC, keyIdOf, signIdentity, verifyIdentity } from "./identity.mjs";
import { SHARED_ACCEPT_SEC, ensureIdentityKey, ensureIdentityKeys, identityKeyFile, keyringFile, readIdentityKey, readKeyring, signingKeyFile } from "./identity-key.mjs";
import { sharedIdentity, testIdentity } from "./identity.fixture.mjs";

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const WHO = { uid: "65f0c0ffee0123456789abcd", email: "Ada@Example.com" };
const temp = () => mkdtempSync(join(tmpdir(), "identity-key-"));

const HOME = temp();
const KEYS = testIdentity("t", { home: HOME });
const ring = (shared = null) => ({ tenant: "t", keys: readKeyring(keyringFile("t", HOME)).keys, shared });
const VERIFIER = ring();

/** `value` with its claims changed by `edit`, signed again by `signer` when one is given, else left with its old signature. */
function reclaimed(value, edit, signer) {
  const [v, body, sig] = value.split(".");
  const next = `${v}.${Buffer.from(JSON.stringify(edit(JSON.parse(Buffer.from(body, "base64url"))))).toString("base64url")}`;
  return `${next}.${signer ? sign(null, Buffer.from(next), signer.key).toString("base64url") : sig}`;
}

test("a signed identity verifies to the user id, the lowercased email and the tenant, and the header name is fixed", () => {
  assert.equal(IDENTITY_HEADER, "x-vera-identity");
  const checked = verifyIdentity(signIdentity(WHO, KEYS.head, { now: NOW }), VERIFIER, { now: NOW + 1000 });
  assert.equal(checked.ok, true);
  const { userId, email, tenant, signer } = checked.identity;
  assert.deepEqual({ userId, email, tenant, signer }, { userId: WHO.uid, email: "ada@example.com", tenant: "t", signer: "head" });
});

test("a key the service does not know, an edited claim and an edited signature are all refused", () => {
  const value = signIdentity(WHO, KEYS.head, { now: NOW });
  const elsewhere = testIdentity("t", { home: temp() });
  assert.equal(verifyIdentity(signIdentity(WHO, elsewhere.head, { now: NOW }), VERIFIER, { now: NOW }).reason, "unknown signing key");
  // Another installation's private key under this one's key id.
  assert.equal(verifyIdentity(signIdentity(WHO, { ...elsewhere.head, kid: KEYS.head.kid }, { now: NOW }), VERIFIER, { now: NOW }).reason, "bad signature");
  assert.equal(verifyIdentity(reclaimed(value, (claims) => ({ ...claims, uid: "someone-else" })), VERIFIER, { now: NOW }).reason, "bad signature");
  const at = value.lastIndexOf(".") + 1;
  const edited = `${value.slice(0, at)}${value[at] === "A" ? "B" : "A"}${value.slice(at + 1)}`;
  assert.equal(verifyIdentity(edited, VERIFIER, { now: NOW }).reason, "bad signature");
});

test("another tenant's identity and one that names none are refused, though the head signed it", () => {
  const other = signIdentity(WHO, { ...KEYS.head, tenant: "u" }, { now: NOW });
  assert.equal(verifyIdentity(other, VERIFIER, { now: NOW }).reason, "identity for another tenant");
  const none = reclaimed(signIdentity(WHO, KEYS.head, { now: NOW }), ({ tid, ...claims }) => claims, KEYS.head);
  assert.equal(verifyIdentity(none, VERIFIER, { now: NOW }).reason, "identity without a tenant");
  assert.throws(() => signIdentity(WHO, { ...KEYS.head, tenant: undefined }), /tenant/);
});

test("a service's own key makes no identity of a person: only the door that names it takes it, for its one audience", () => {
  const own = signIdentity({ ...WHO, aud: "skills" }, KEYS.signer("skills"), { now: NOW });
  assert.equal(verifyIdentity(own, VERIFIER, { now: NOW, aud: "skills" }).reason, "this key does not sign for this service");
  assert.equal(verifyIdentity(own, VERIFIER, { now: NOW, aud: "skills", signers: ["head", "skills"] }).identity.signer, "skills");
  const wider = signIdentity({ ...WHO, aud: "settings" }, KEYS.signer("skills"), { now: NOW });
  assert.equal(verifyIdentity(wider, VERIFIER, { now: NOW, signers: ["head", "skills"] }).reason, "identity for another service");
  const operator = signIdentity({ ...WHO, aud: "erasure" }, KEYS.signer("operator"), { now: NOW });
  assert.equal(verifyIdentity(operator, VERIFIER, { now: NOW, signers: ["head", "operator"] }).reason, "identity for another service");
});

test("an expired identity and one from the future are refused; the skew window is honoured", () => {
  const value = signIdentity(WHO, KEYS.head, { now: NOW, ttlSec: 60 });
  assert.equal(verifyIdentity(value, VERIFIER, { now: NOW + 61_000 }).reason, "identity expired");
  assert.equal(verifyIdentity(value, VERIFIER, { now: NOW - (CLOCK_SKEW_SEC + 5) * 1000 }).reason, "identity from the future");
  assert.equal(verifyIdentity(value, VERIFIER, { now: NOW - (CLOCK_SKEW_SEC - 5) * 1000 }).ok, true);
});

test("a lifetime over the ceiling cannot be signed, and one forged with the real key is still refused; the code reader's lives longer", () => {
  assert.throws(() => signIdentity(WHO, KEYS.head, { now: NOW, ttlSec: MAX_TTL_SEC + 1 }), /lives 1 to/);
  const day = reclaimed(signIdentity(WHO, KEYS.head, { now: NOW }), (claims) => ({ ...claims, exp: claims.iat + 86_400 }), KEYS.head);
  assert.equal(verifyIdentity(day, VERIFIER, { now: NOW }).reason, "malformed identity");
  const long = signIdentity({ ...WHO, aud: "code-read" }, KEYS.head, { now: NOW, ttlSec: CODE_READ_TTL_SEC });
  assert.equal(verifyIdentity(long, VERIFIER, { now: NOW + (CODE_READ_TTL_SEC - 1) * 1000, aud: "code-read" }).ok, true);
});

test("a missing, repeated, oversized or malformed header and a missing key refuse and never throw", () => {
  const value = signIdentity(WHO, KEYS.head, { now: NOW });
  assert.equal(verifyIdentity(undefined, VERIFIER, { now: NOW }).ok, false);
  assert.equal(verifyIdentity([value, value], VERIFIER, { now: NOW }).ok, false);
  assert.equal(verifyIdentity("x".repeat(5000), VERIFIER, { now: NOW }).reason, "identity too long");
  assert.equal(verifyIdentity("a.b", VERIFIER, { now: NOW }).reason, "malformed identity");
  assert.equal(verifyIdentity("v4.e30.x", VERIFIER, { now: NOW }).reason, "malformed identity");
  assert.equal(verifyIdentity(value, null, { now: NOW }).reason, "no identity key");
  assert.equal(verifyIdentity(value, "k".repeat(64), { now: NOW }).reason, "no identity key");
});

test("an identity minted for one service is refused by another, and one that names none by a verifier that wants one", () => {
  const forDispatch = signIdentity({ ...WHO, aud: "dispatch" }, KEYS.head, { now: NOW });
  assert.equal(verifyIdentity(forDispatch, VERIFIER, { now: NOW, aud: "dispatch" }).ok, true);
  assert.equal(verifyIdentity(forDispatch, VERIFIER, { now: NOW, aud: ["pages", "dispatch"] }).ok, true);
  assert.equal(verifyIdentity(forDispatch, VERIFIER, { now: NOW, aud: "escalation" }).reason, "identity for another service");
  assert.equal(verifyIdentity(signIdentity(WHO, KEYS.head, { now: NOW }), VERIFIER, { now: NOW, aud: "dispatch" }).reason, "identity for another service");
});

test("an identity with no usable uid, email or key cannot be signed", () => {
  assert.throws(() => signIdentity({ uid: "", email: "a@b.co" }, KEYS.head), /uid/);
  assert.throws(() => signIdentity({ uid: "a b", email: "a@b.co" }, KEYS.head), /uid/);
  assert.throws(() => signIdentity({ uid: "u1", email: "not-an-email" }, KEYS.head), /email/);
  assert.throws(() => signIdentity(WHO, "k".repeat(64)), /no key/);
  assert.throws(() => signIdentity(WHO, null), /no key/);
});

test("a voice claim is signed, verified and validated; an edited one is refused", () => {
  const value = signIdentity({ ...WHO, voice: "elia" }, KEYS.head, { now: NOW });
  assert.equal(verifyIdentity(value, VERIFIER, { now: NOW }).identity.voice, "elia");
  assert.throws(() => signIdentity({ ...WHO, voice: "../x" }, KEYS.head, { now: NOW }), /agent/);
  assert.equal(verifyIdentity(reclaimed(value, (claims) => ({ ...claims, voice: "lucia" })), VERIFIER, { now: NOW }).reason, "bad signature");
});

test("the old shared secret is taken only while it is accepted, and the new value inside an old one is what counts", () => {
  const claims = { uid: WHO.uid, email: "ada@example.com", aud: "pages" };
  const old = sharedIdentity(claims, KEYS.shared, { now: NOW });
  assert.equal(verifyIdentity(old, ring(KEYS.shared), { now: NOW, aud: "pages" }).identity.signer, "shared");
  assert.equal(verifyIdentity(old, ring(KEYS.shared), { now: NOW, aud: "pages" }).identity.tenant, "t");
  assert.equal(verifyIdentity(old, ring(), { now: NOW, aud: "pages" }).reason, "bad signature");
  // What the head sends during the release of an update: an old value a service of before reads, carrying the new one.
  const both = sharedIdentity({ ...claims, v2: signIdentity({ ...WHO, aud: "pages" }, KEYS.head, { now: NOW }) }, KEYS.shared, { now: NOW });
  assert.equal(verifyIdentity(both, ring(KEYS.shared), { now: NOW, aud: "pages" }).identity.signer, "head");
  assert.equal(verifyIdentity(both, ring(), { now: NOW, aud: "pages" }).identity.signer, "head");
  // An outer value cannot widen what the inner one says.
  const wrapped = sharedIdentity({ ...claims, v2: signIdentity({ ...WHO, aud: "skills" }, KEYS.signer("skills"), { now: NOW }) }, KEYS.shared, { now: NOW });
  assert.equal(verifyIdentity(wrapped, ring(KEYS.shared), { now: NOW, aud: "pages" }).ok, false);
});

test("an update over the shared secret is accepted until another release is rendered and its entry is kept; a fresh installation has none", () => {
  const home = temp();
  const shared = () => readKeyring(keyringFile("t", home)).shared;
  ensureIdentityKeys("t", { home, release: "r1", now: NOW });
  assert.equal(shared(), null, "a fresh installation");
  ensureIdentityKeys("t", { home, upgraded: true, release: "r1", now: NOW });
  assert.deepEqual(shared(), { release: "r1", until: NOW / 1000 + SHARED_ACCEPT_SEC });
  ensureIdentityKeys("t", { home, release: "r1", now: NOW + 1000 });
  assert.deepEqual(shared(), { release: "r1", until: NOW / 1000 + SHARED_ACCEPT_SEC }, "the same release renders again");
  ensureIdentityKeys("t", { home, release: null, now: NOW + 1000 });
  assert.notEqual(shared(), null, "a render that cannot tell its release leaves it");
  ensureIdentityKeys("t", { home, release: "r2", now: NOW + 1000 });
  assert.deepEqual(shared(), { release: "r1", until: 0 }, "the next release accepts it no more, and the head still sends the value of before");
  ensureIdentityKeys("t", { home, release: "r1", now: NOW + 2000 });
  assert.deepEqual(shared(), { release: "r1", until: 0 }, "nor does the release before, rendered again after a failed update");
  ensureIdentityKeys("t", { home, upgraded: true, release: null, now: NOW });
  ensureIdentityKeys("t", { home, release: null, now: NOW + (SHARED_ACCEPT_SEC + 1) * 1000 });
  assert.equal(shared()?.until, NOW / 1000 + SHARED_ACCEPT_SEC, "its time is up for the services, and the head still sends the value of before");
});

test("each signer has a key of its own, made once at 0600 and never replaced; the keyring holds no private half", () => {
  const home = temp();
  ensureIdentityKeys("t", { home });
  const head = readFileSync(signingKeyFile("t", "head", home), "utf8");
  assert.equal(statSync(signingKeyFile("t", "head", home)).mode & 0o777, 0o600);
  assert.notEqual(head, readFileSync(signingKeyFile("t", "skills", home), "utf8"));
  ensureIdentityKeys("t", { home });
  assert.equal(readFileSync(signingKeyFile("t", "head", home), "utf8"), head);
  assert.doesNotMatch(readFileSync(keyringFile("t", home), "utf8"), /PRIVATE/);
});

test("the shared secret file is created once at 0600 under the config home, never replaced, and read back", () => {
  const dir = temp();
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

test("a file that holds no secret is never overwritten, and concurrent creators agree on one", async () => {
  const dir = temp();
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

// The head's spec (`tenantIdentity.spec.js`) holds the same bytes: a member's value never moves, for a service of a release before reads it as it is.
test("a member's value is the same bytes as ever", () => {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]), format: "der", type: "pkcs8" });
  const signer = { kid: keyIdOf(createPublicKey(key)), key, tenant: "acme" };
  const who = { ...WHO, aud: "workspace", voice: "chat", project: "b".repeat(24), machine: "laptop" };
  const claims =
    '{"kid":"324be2dea8bc4446","tid":"acme","uid":"65f0c0ffee0123456789abcd","email":"ada@example.com","iat":1792411200,"exp":1792411260,"aud":"workspace","voice":"chat","project":"bbbbbbbbbbbbbbbbbbbbbbbb","machine":"laptop"}';
  const MEMBER_SIGNATURE = "uze71PiLYxJjHIZsxsh-UsykZOibcJAlJMdoi23hdVBlX9bZjcFEWZj70J0t6NZlfUXCVoEgEeGoPNMPU36FDQ";
  assert.equal(signIdentity(who, signer, { now: NOW }), `v2.${Buffer.from(claims).toString("base64url")}.${MEMBER_SIGNATURE}`);
});

const OUTSIDE = { ...WHO, outside: true, aud: "erasure" };

test("the connectors a person's teams give them are told to the settings service alone, a list never cut", () => {
  const connectors = ["crm", "Team mail"];
  const value = signIdentity({ ...WHO, aud: "settings", connectors }, KEYS.head, { now: NOW });
  const read = (signed, aud) => verifyIdentity(signed, VERIFIER, { now: NOW, ...(aud && { aud }) });
  assert.deepEqual(read(value, "settings").identity.connectors, connectors);

  /* Signed for another service, the claim is no part of the identity, however it got there. */
  const other = reclaimed(signIdentity({ ...WHO, aud: "watch" }, KEYS.head, { now: NOW }), (claims) => ({ ...claims, connectors }), KEYS.head);
  assert.equal(read(other, "watch").ok, true);
  assert.equal(read(other, "watch").identity.connectors, undefined);

  const long = Array.from({ length: 20 }, (_, i) => `connector-${i}-${"x".repeat(48)}`);
  for (const bad of [{ aud: "watch", connectors }, { aud: "settings", connectors: long }, { aud: "settings", connectors: [""] }])
    assert.throws(() => signIdentity({ ...WHO, ...bad }, KEYS.head, { now: NOW }), /connectors/);
  assert.equal(read(reclaimed(value, (claims) => ({ ...claims, connectors: long }), KEYS.head), "settings").ok, false);
});

test("somebody outside the installation is a v3 value with an address and no email, taken only by a door that serves them", () => {
  const value = signIdentity(OUTSIDE, KEYS.head, { now: NOW });
  assert.equal(value.split(".")[0], "v3");
  assert.equal(verifyIdentity(value, VERIFIER, { now: NOW, aud: "erasure" }).reason, "not open to people outside the installation");
  const { identity } = verifyIdentity(value, VERIFIER, { now: NOW, aud: "erasure", outsiders: true });
  assert.deepEqual({ userId: identity.userId, address: identity.address, outside: identity.outside, email: identity.email }, { userId: WHO.uid, address: "ada@example.com", outside: true, email: undefined });
});

test("an outsider's value cannot be turned into a member's, in another version or inside a value of before", () => {
  const value = signIdentity(OUTSIDE, KEYS.head, { now: NOW });
  const [, body, signature] = value.split(".");
  assert.equal(verifyIdentity(`v2.${body}.${signature}`, VERIFIER, { now: NOW }).reason, "bad signature");
  // A wrapper holding it, made by whoever has the old secret, is not followed: what is left has no email.
  const secret = "s".repeat(48);
  const wrapped = sharedIdentity({ uid: WHO.uid, address: "ada@example.com", v2: value }, secret, { now: NOW });
  assert.equal(verifyIdentity(wrapped, ring(secret), { now: NOW, outsiders: true }).reason, "malformed identity");
});

test("an outsider's value names a service and no voice, project or machine, whoever made it", () => {
  assert.throws(() => signIdentity({ ...OUTSIDE, aud: undefined }, KEYS.head, { now: NOW }), /names a service/);
  for (const extra of [{ voice: "chat" }, { project: "b".repeat(24) }, { machine: "laptop" }]) assert.throws(() => signIdentity({ ...OUTSIDE, ...extra }, KEYS.head, { now: NOW }), /no voice, project or machine/);
  const taken = (edit) => verifyIdentity(reclaimed(signIdentity(OUTSIDE, KEYS.head, { now: NOW }), edit, KEYS.head), VERIFIER, { now: NOW, outsiders: true }).ok;
  assert.equal(taken((claims) => claims), true);
  assert.equal(taken(({ aud, ...claims }) => claims), false);
  for (const extra of [{ email: "ada@example.com" }, { voice: "chat" }, { project: "b".repeat(24) }, { machine: "laptop" }]) assert.equal(taken((claims) => ({ ...claims, ...extra })), false, Object.keys(extra)[0]);
});
