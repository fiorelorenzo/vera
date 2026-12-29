// A signed-in person's identity, as the head hands it to the host services.
//
// Why a signed value. The services are on loopback behind one shared bearer each; none of them can tell two signed-in users apart, and a user id taken from a
// request body, a query string or an MCP argument would be a value the model or a page can set. So the head, which authenticated the person, says who they are and
// which tenant they are in, in one header, `x-vera-identity`, signed with a private key that only the head has; a service checks it with the public one
// (`identity-key.mjs`, the keyring) and so can never make one:
//
//   v2.<base64url JSON claims>.<base64url Ed25519(private key, "v2." + the claims part)>
//
// Claims: `kid` (which public key checks it), `tid` (the tenant), `uid` (the head's user id), `email`, `iat` and `exp` (seconds, at most `maxTtlSec(aud)` apart),
// `aud` (the service it is minted for) and, optionally, `voice` (the voice the call goes through), `project` and `machine`. The role and the capabilities are NOT
// claims: they are resolved from the tenant file by email (`capabilities.mjs`), so a role changed in the file takes effect on the next call and nothing the head
// signs can widen what the file grants.
//
// Somebody with an account and no place in the installation (the head's `PERSON` role) is signed as `v3`, the same way, with `address` in place of `email` and
// always an `aud`. The version, and not a claim, says so: a verifier that does not know it refuses the value, where it would have ignored a claim and read the
// person as a member. Only a door that passes `outsiders` takes one, and it reads no roster for them.
//
// Who signs what (`SIGNERS`). The head signs for every audience. The few actions with no person at hand have a key of their own, which signs one audience and is
// accepted only by the door that names it (`signers`); every other service refuses it, so a service can never pass for a person at another.
//
// Before these keys, one shared secret signed and checked (`v1.<claims>.<HMAC-SHA256>`). For one release after an update it is still accepted by the services that
// hold it (`verifier.shared`, `docs/develop/identity.md`); the head then wraps the new value inside the old one, so a rollback in between keeps working.
//
// Verification never throws and never says why in a way that helps a guesser: it returns `{ ok: false, reason }` with a short, fixed reason for the log. A missing
// header, a malformed one, a wrong signature, an expired one, another audience and another tenant are all refusals; the caller decides what a refusal costs (a 401).
import { createHash, createHmac, sign, timingSafeEqual, verify } from "node:crypto";

export const IDENTITY_HEADER = "x-vera-identity";
export const IDENTITY_VERSION = "v2";
/** The version of a value for somebody outside the installation. */
export const OUTSIDE_VERSION = "v3";
/** What a tool call carrying an identity of somebody outside is answered. */
export const OUTSIDE_TOOL_REFUSAL = "somebody outside the installation has no tools here";
/** Whether a request carries an identity of somebody outside the installation, read before it is verified: only to refuse it, which a forged one deserves too. */
export const isOutsideIdentity = (headers) => String(headers?.[IDENTITY_HEADER] ?? "").startsWith(`${OUTSIDE_VERSION}.`);
/** What a service that is never given the old secret says of a value of before while an update's window is open: the head has not moved yet. */
export const UPDATE_RUNNING = "an update is running, try again in a few minutes";
/** The head signs a fresh value per request; five minutes is the ceiling a verifier accepts for one. */
export const MAX_TTL_SEC = 300;
/** The code reader's research runs inside one tool call of at most ten minutes and uses the call's identity to its end: it cannot sign a new one. */
export const CODE_READ_TTL_SEC = 600;
export const maxTtlSec = (aud) => (aud === "code-read" ? CODE_READ_TTL_SEC : MAX_TTL_SEC);
/** Clock skew a verifier tolerates on `iat`, in seconds. The services and the head share one box. */
export const CLOCK_SKEW_SEC = 30;
export const DEFAULT_TTL_SEC = 60;
/** A header with the old value around the new one (the release of the update) is the longest there is. */
const MAX_HEADER_BYTES = 4096;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VOICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
/** A chat project's id, the head's own. */
const PROJECT = /^[0-9a-f]{24}$/;
/**
 * `connectors`: the connectors the person's teams give them, which the head says per request (`docs/develop/identity.md`,
 * "What a team is given"), for the audience `settings` alone; a verifier at any other ignores it. Names only, their JSON at
 * most this long: the head refuses a give past it, so no list is ever cut.
 */
export const MAX_CONNECTOR_CLAIM_BYTES = 1024;
const CONNECTOR_AUDIENCE = "settings";
/* A connector's name is whatever the tenant file calls it, so only the list's size is held. */
const isConnectorList = (list) => Array.isArray(list) && list.every((name) => typeof name === "string" && name !== "") && Buffer.byteLength(JSON.stringify(list)) <= MAX_CONNECTOR_CLAIM_BYTES;

/** The services with MCP tools, which `doctor` probes as the owner with the operator's key. */
const MCP_AUDIENCES = Object.freeze(["artifacts", "code", "code-read", "dispatch", "escalation", "pages", "planning", "projects", "skills", "watch", "websearch", "workspace"]);

/**
 * Every key that signs identities, and the audiences it signs for (`null`: any). `head` is the person at hand. `operator` is `doctor`'s own check of an
 * installation: the owner only, and only the read a check makes (`PROBE`). The rest are one service each, for work nobody is waiting for: the model and the
 * accounts of the person that work is about, asked of Settings.
 */
export const SIGNERS = Object.freeze({
  head: Object.freeze({ audiences: null }),
  operator: Object.freeze({ audiences: MCP_AUDIENCES }),
  skills: Object.freeze({ audiences: Object.freeze(["skills"]) }),
  projects: Object.freeze({ audiences: Object.freeze(["projects"]) }),
  memory: Object.freeze({ audiences: Object.freeze(["memory"]) }),
});

/** Marks the headers of a call that is a check's read (`skills/mcp-http.mjs`): the only call the operator's key is accepted on. A request cannot set a symbol. */
export const PROBE = Symbol.for("vera.identity.probe");

/** The id a public key is known by in the keyring. */
export const keyIdOf = (publicKey) => createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);

const b64 = (value) => Buffer.from(value).toString("base64url");
const refuse = (reason) => ({ ok: false, reason });

/** The identity claims of a signed-in person, validated and normalised; throws on anything the verifier would refuse. */
function claimsOf({ uid, email, outside, aud, voice, project, machine, connectors }, now, ttlSec) {
  if (typeof uid !== "string" || !UID.test(uid)) throw new Error("an identity needs a uid of 1 to 64 letters, digits and . _ : -");
  if (typeof email !== "string" || !EMAIL.test(email.trim())) throw new Error("an identity needs an email address");
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > maxTtlSec(aud)) throw new Error(`an identity lives 1 to ${maxTtlSec(aud)} seconds`);
  if (voice !== undefined && (typeof voice !== "string" || !VOICE.test(voice))) throw new Error("an identity's agent is 1 to 64 letters, digits and . _ -, starting with a letter or digit");
  if (project !== undefined && (typeof project !== "string" || !PROJECT.test(project))) throw new Error("an identity's project is a project id");
  if (machine !== undefined && (typeof machine !== "string" || !VOICE.test(machine))) throw new Error("an identity's machine is a paired machine's id");
  if (connectors !== undefined && (outside || aud !== CONNECTOR_AUDIENCE || !isConnectorList(connectors))) throw new Error("an identity's connectors are a short list of names, for the settings service alone");
  const iat = Math.floor(now / 1000);
  const address = email.trim().toLowerCase();
  if (outside) {
    if (!aud || voice !== undefined || project !== undefined || machine !== undefined) throw new Error("an identity of somebody outside the installation names a service and no voice, project or machine");
    return { uid, address, iat, exp: iat + ttlSec, aud: String(aud) };
  }
  return { uid, email: address, iat, exp: iat + ttlSec, ...(aud ? { aud: String(aud) } : {}), ...(voice ? { voice } : {}), ...(project ? { project } : {}), ...(machine ? { machine } : {}), ...(connectors?.length ? { connectors } : {}) };
}

/**
 * The header value for one person, signed with one key. `signer` is a private key with its id and the tenant it signs for (`identity-service.mjs`).
 * @param {{ uid: string, email: string, outside?: boolean, aud?: string, voice?: string, project?: string, machine?: string }} who `outside`: they are not of the installation; `voice`: the voice the call is made through, when there is one (the workspace service scopes a call to that voice's folder); `project`: the project of the chat that makes it; `machine`: the paired machine of the person whose agent makes it
 * @param {{ kid: string, key: import("node:crypto").KeyObject, tenant: string }} signer
 * @param {{ now?: number, ttlSec?: number }} [opts] `now` in milliseconds
 */
export function signIdentity(who, signer, { now = Date.now(), ttlSec = DEFAULT_TTL_SEC } = {}) {
  if (!signer?.key || typeof signer.kid !== "string") throw new Error("there is no key to sign an identity with");
  if (typeof signer.tenant !== "string" || !TENANT.test(signer.tenant)) throw new Error("an identity needs the tenant it is for");
  const version = who.outside ? OUTSIDE_VERSION : IDENTITY_VERSION;
  const body = `${version}.${b64(JSON.stringify({ kid: signer.kid, tid: signer.tenant, ...claimsOf(who, now, ttlSec) }))}`;
  return `${body}.${sign(null, Buffer.from(body), signer.key).toString("base64url")}`;
}

function parsed(part) {
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return claims !== null && typeof claims === "object" ? claims : null;
  } catch {
    return null;
  }
}

/** The claims of a value whose signature holds, checked: what the caller gets, or why not. */
function checked(claims, { signer, tenant, now, aud, outside = false }) {
  const { uid, iat, exp } = claims;
  const address = outside ? claims.address : claims.email;
  if (typeof uid !== "string" || !UID.test(uid) || typeof address !== "string" || !EMAIL.test(address)) return refuse("malformed identity");
  if (outside && [claims.email, claims.voice, claims.project, claims.machine].some((claim) => claim !== undefined)) return refuse("malformed identity");
  if (!Number.isInteger(iat) || !Number.isInteger(exp) || exp - iat < 1 || exp - iat > maxTtlSec(claims.aud)) return refuse("malformed identity");
  const seconds = Math.floor(now / 1000);
  if (seconds + CLOCK_SKEW_SEC < iat) return refuse("identity from the future");
  if (seconds > exp) return refuse("identity expired");
  if (claims.voice !== undefined && (typeof claims.voice !== "string" || !VOICE.test(claims.voice))) return refuse("malformed identity");
  if (claims.project !== undefined && (typeof claims.project !== "string" || !PROJECT.test(claims.project))) return refuse("malformed identity");
  if (claims.machine !== undefined && (typeof claims.machine !== "string" || !VOICE.test(claims.machine))) return refuse("malformed identity");
  if (aud !== undefined && !(Array.isArray(aud) ? aud.includes(claims.aud) : claims.aud === aud)) return refuse("identity for another service");
  // Only an erasure's claims carry it (`../erasure/route.mjs`): the addresses that are this account's alone.
  const { addresses } = claims;
  if (addresses !== undefined && (!Array.isArray(addresses) || addresses.length > 8 || !addresses.every((address) => typeof address === "string" && EMAIL.test(address)))) return refuse("malformed identity");
  const connectors = claims.aud === CONNECTOR_AUDIENCE ? claims.connectors : undefined;
  if (connectors !== undefined && (outside || !isConnectorList(connectors))) return refuse("malformed identity");
  return {
    ok: true,
    identity: {
      userId: uid,
      // Never `email` for somebody outside: what matches a roster, an `owner:` or a grant finds nothing to match.
      ...(outside ? { address: address.toLowerCase(), outside } : { email: address.toLowerCase() }),
      exp,
      tenant,
      signer,
      ...(claims.aud ? { aud: claims.aud } : {}),
      ...(addresses ? { addresses: addresses.map((address) => address.toLowerCase()) } : {}),
      ...(claims.voice ? { voice: claims.voice } : {}),
      ...(claims.project ? { project: claims.project } : {}),
      ...(claims.machine ? { machine: claims.machine } : {}),
      ...(connectors ? { connectors } : {}),
    },
  };
}

/**
 * The tenant a value names, unchecked, or null: what a verifier of many tenants (the connect service) picks its keys by. Nothing of it is trusted until
 * `verifyIdentity` has checked the value with that tenant's keys, which refuses any other.
 */
export function claimedTenant(value) {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_HEADER_BYTES) return null;
  const [version, part] = value.split(".");
  const claims = part ? parsed(part) : null;
  if (version === "v1" && typeof claims?.v2 === "string" && claims.v2.startsWith("v2.")) return claimedTenant(claims.v2);
  return typeof claims?.tid === "string" && TENANT.test(claims.tid) ? claims.tid : null;
}

/**
 * Checks a header value. Returns `{ ok: true, identity: { userId, email, tenant, signer, aud?, exp, ... } }` or `{ ok: false, reason }`; somebody outside
 * the installation is `{ userId, address, outside: true, ... }`, with no `email`.
 * @param {unknown} value the header as received (a repeated header arrives as an array and is refused)
 * @param {{ tenant: string, keys: Map<string, { signer: string, publicKey: import("node:crypto").KeyObject }>, shared: string | null, updating?: boolean } | null} verifier
 *   what this service checks with (`identity-service.mjs`): the one tenant it serves, the public keys, the old shared secret while it is still accepted and
 *   this service holds it, and whether that window is open (`updating`)
 * @param {{ now?: number, aud?: string | string[], signers?: string[], outsiders?: boolean }} [opts] `aud`: a value that names another audience is refused;
 *   `signers`: whose signature this door takes (`SIGNERS`), the head's alone unless said; `outsiders`: the door serves people outside the installation too
 */
export function verifyIdentity(value, verifier, { now = Date.now(), aud, signers = ["head"], outsiders = false } = {}) {
  if (typeof verifier?.tenant !== "string" || !verifier.tenant || !verifier.keys) return refuse("no identity key");
  if (typeof value !== "string" || value.length === 0) return refuse("no identity");
  if (Buffer.byteLength(value) > MAX_HEADER_BYTES) return refuse("identity too long");
  const parts = value.split(".");
  if (parts.length !== 3 || ![IDENTITY_VERSION, OUTSIDE_VERSION, "v1"].includes(parts[0])) return refuse("malformed identity");
  const claims = parsed(parts[1]);
  if (!claims) return refuse("malformed identity");
  const body = `${parts[0]}.${parts[1]}`;

  if (parts[0] === "v1") {
    // The head of the release of an update carries the new value inside the old one: the new one is what counts.
    if (typeof claims.v2 === "string" && claims.v2.startsWith("v2.")) return verifyIdentity(claims.v2, verifier, { now, aud, signers });
    if (!verifier.shared) return refuse(verifier.updating ? UPDATE_RUNNING : "bad signature");
    const given = Buffer.from(parts[2], "base64url");
    const expected = createHmac("sha256", verifier.shared).update(body).digest();
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse("bad signature");
    if (!signers.includes("head")) return refuse("this key does not sign for this service");
    // The shared secret is older than tenants: there was one, and it is this one.
    return checked(claims, { signer: "shared", tenant: verifier.tenant, now, aud });
  }

  const held = verifier.keys.get(claims.kid);
  if (!held) return refuse("unknown signing key");
  if (!verify(null, Buffer.from(body), held.publicKey, Buffer.from(parts[2], "base64url"))) return refuse("bad signature");
  const audiences = SIGNERS[held.signer]?.audiences;
  if (!signers.includes(held.signer) || audiences === undefined) return refuse("this key does not sign for this service");
  if (audiences !== null && !audiences.includes(claims.aud)) return refuse("identity for another service");
  if (claims.tid !== verifier.tenant) return refuse(claims.tid ? "identity for another tenant" : "identity without a tenant");
  const outside = parts[0] === OUTSIDE_VERSION;
  if (outside && (!outsiders || !claims.aud)) return refuse("not open to people outside the installation");
  return checked(claims, { signer: held.signer, tenant: verifier.tenant, now, aud, outside });
}
