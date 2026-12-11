// The signed identity header, minted where only this directory exists (LOR-637).
//
// The head's PreToolUse hook runs inside the head's container, which mounts `/app/browser-guard` and nothing of
// `packages/core`, so it cannot import `@assistant/core/identity.mjs`. This is the signing half of that file, kept to
// `node:crypto`: the same `v1.<base64url claims>.<base64url HMAC-SHA256(key, "v1." + claims)>` value, which the host
// services verify with `verifyIdentity`. `identity-header.test.mjs` signs here and verifies there, so the two cannot
// drift apart unnoticed. The role is never a claim: the services resolve it from the tenant file by email.
import { createHmac } from "node:crypto";

export const IDENTITY_HEADER = "x-assistant-identity";
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const b64 = (value) => Buffer.from(value).toString("base64url");

/**
 * The header value for one person, or null when there is nothing to sign (no key, or no id or email the head gave the
 * hook): a request without it is refused by a multi-user installation, which is the safe way to fail.
 * @param {{ uid?: unknown, email?: unknown, aud: string }} who
 * @param {string|undefined} key `ASSISTANT_IDENTITY_KEY`
 * @param {{ now?: number, ttlSec?: number }} [opts]
 */
export function identityHeaderFor({ uid, email, aud }, key, { now = Date.now(), ttlSec = 60 } = {}) {
  if (typeof key !== "string" || key.length < 32) return null;
  if (typeof uid !== "string" || !UID.test(uid) || typeof email !== "string" || !EMAIL.test(email.trim())) return null;
  const iat = Math.floor(now / 1000);
  const body = `v1.${b64(JSON.stringify({ uid, email: email.trim().toLowerCase(), iat, exp: iat + ttlSec, aud }))}`;
  return `${body}.${b64(createHmac("sha256", key).update(body).digest())}`;
}
