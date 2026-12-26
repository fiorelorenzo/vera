// A signed-in person's identity, as the head hands it to the host services.
//
// Why a signed value. The dispatch server, the escalation service, the live browser service and the
// watcher are on loopback and sit behind one shared bearer each; none of them can tell two signed-in users
// apart, and a user id taken from a request body, a query string or an MCP argument would be a value the
// model or a page can set. So the head, which authenticated the person, says who they are in one header,
// `x-vera-identity`, signed with a key only the head and the host services hold (`identity-key.mjs`):
//
//   v1.<base64url JSON claims>.<base64url HMAC-SHA256(key, "v1." + the claims part)>
//
// Claims: `uid` (the head's user id, the one `inbox.senders[].userId` names), `email`, `iat` and `exp`
// (seconds, at most `MAX_TTL_SEC` apart), and optionally `aud` (the service it is minted for) and `voice` (the voice the call goes through). The role and
// the capabilities are NOT claims: they are resolved from the tenant file by email (`capabilities.mjs`), so a
// role changed in the file takes effect on the next call and nothing the head signs can widen what the file
// grants.
//
// Verification never throws and never says why in a way that helps a guesser: it returns `{ ok: false,
// reason }` with a short, fixed reason for the log. A missing header, a malformed one, a wrong signature, an
// expired one and a wrong audience are all refusals; the caller decides what a refusal costs (a 401).
import { createHmac, timingSafeEqual } from "node:crypto";

export const IDENTITY_HEADER = "x-vera-identity";
export const IDENTITY_VERSION = "v1";
/** The head signs a fresh value per request; five minutes is the ceiling a verifier accepts for one. */
export const MAX_TTL_SEC = 300;
/** Clock skew a verifier tolerates on `iat`, in seconds. The services and the head share one box. */
export const CLOCK_SKEW_SEC = 30;
export const DEFAULT_TTL_SEC = 60;
const MAX_HEADER_BYTES = 2048;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const VOICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
/** A chat project's id, the head's own. */
const PROJECT = /^[0-9a-f]{24}$/;

const b64 = (value) => Buffer.from(value).toString("base64url");
const mac = (key, text) => createHmac("sha256", key).update(text).digest();

/** The identity claims of a signed-in person, validated and normalised; throws on anything the verifier would refuse. */
function claimsOf({ uid, email, aud, voice, project, machine }, now, ttlSec) {
  if (typeof uid !== "string" || !UID.test(uid)) throw new Error("an identity needs a uid of 1 to 64 letters, digits and . _ : -");
  if (typeof email !== "string" || !EMAIL.test(email.trim())) throw new Error("an identity needs an email address");
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > MAX_TTL_SEC) throw new Error(`an identity lives 1 to ${MAX_TTL_SEC} seconds`);
  if (voice !== undefined && (typeof voice !== "string" || !VOICE.test(voice))) throw new Error("an identity's voice is 1 to 64 letters, digits and . _ -, starting with a letter or digit");
  if (project !== undefined && (typeof project !== "string" || !PROJECT.test(project))) throw new Error("an identity's project is a project id");
  if (machine !== undefined && (typeof machine !== "string" || !VOICE.test(machine))) throw new Error("an identity's machine is a paired machine's id");
  const iat = Math.floor(now / 1000);
  return { uid, email: email.trim().toLowerCase(), iat, exp: iat + ttlSec, ...(aud ? { aud: String(aud) } : {}), ...(voice ? { voice } : {}), ...(project ? { project } : {}), ...(machine ? { machine } : {}) };
}

/**
 * The header value for one signed-in person. `key` is the shared secret (`identity-key.mjs`).
 * @param {{ uid: string, email: string, aud?: string, voice?: string, project?: string, machine?: string }} who `voice`: the voice the call is made through, when there is one (the workspace service scopes a call to that voice's folder); `project`: the project of the chat that makes it; `machine`: the paired machine of the person whose agent makes it
 * @param {string} key
 * @param {{ now?: number, ttlSec?: number }} [opts] `now` in milliseconds
 */
export function signIdentity(who, key, { now = Date.now(), ttlSec = DEFAULT_TTL_SEC } = {}) {
  if (typeof key !== "string" || key.length < 32) throw new Error("the identity key is missing or shorter than 32 characters");
  const body = `${IDENTITY_VERSION}.${b64(JSON.stringify(claimsOf(who, now, ttlSec)))}`;
  return `${body}.${b64(mac(key, body))}`;
}

/**
 * Checks a header value. Returns `{ ok: true, identity: { userId, email, aud?, exp } }` or `{ ok: false, reason }`.
 * @param {unknown} value the header as received (a repeated header arrives as an array and is refused)
 * @param {string|null} key
 * @param {{ now?: number, aud?: string }} [opts] `aud`: when given, a value that names another audience is refused
 */
export function verifyIdentity(value, key, { now = Date.now(), aud } = {}) {
  if (typeof key !== "string" || key.length < 32) return { ok: false, reason: "no identity key" };
  if (typeof value !== "string" || value.length === 0) return { ok: false, reason: "no identity" };
  if (Buffer.byteLength(value) > MAX_HEADER_BYTES) return { ok: false, reason: "identity too long" };
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== IDENTITY_VERSION) return { ok: false, reason: "malformed identity" };
  const body = `${parts[0]}.${parts[1]}`;
  const given = Buffer.from(parts[2], "base64url");
  const expected = mac(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad signature" };
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed identity" };
  }
  const { uid, email, iat, exp } = claims ?? {};
  if (typeof uid !== "string" || !UID.test(uid) || typeof email !== "string" || !EMAIL.test(email)) return { ok: false, reason: "malformed identity" };
  if (!Number.isInteger(iat) || !Number.isInteger(exp) || exp - iat < 1 || exp - iat > MAX_TTL_SEC) return { ok: false, reason: "malformed identity" };
  const seconds = Math.floor(now / 1000);
  if (seconds + CLOCK_SKEW_SEC < iat) return { ok: false, reason: "identity from the future" };
  if (seconds > exp) return { ok: false, reason: "identity expired" };
  if (claims.voice !== undefined && (typeof claims.voice !== "string" || !VOICE.test(claims.voice))) return { ok: false, reason: "malformed identity" };
  if (claims.project !== undefined && (typeof claims.project !== "string" || !PROJECT.test(claims.project))) return { ok: false, reason: "malformed identity" };
  if (claims.machine !== undefined && (typeof claims.machine !== "string" || !VOICE.test(claims.machine))) return { ok: false, reason: "malformed identity" };
  if (aud !== undefined && claims.aud !== aud) return { ok: false, reason: "identity for another service" };
  // Only an erasure's claims carry it (`../erasure/route.mjs`): the addresses that are this account's alone.
  const { addresses } = claims;
  if (addresses !== undefined && (!Array.isArray(addresses) || addresses.length > 8 || !addresses.every((address) => typeof address === "string" && EMAIL.test(address)))) return { ok: false, reason: "malformed identity" };
  return { ok: true, identity: { userId: uid, email: email.toLowerCase(), exp, ...(claims.aud ? { aud: claims.aud } : {}), ...(addresses ? { addresses: addresses.map((address) => address.toLowerCase()) } : {}), ...(claims.voice ? { voice: claims.voice } : {}), ...(claims.project ? { project: claims.project } : {}), ...(claims.machine ? { machine: claims.machine } : {}) } };
}
