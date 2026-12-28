// What a host service needs to check a request's identity: the public keys and the tenant it serves, read per request (a render that creates them after the
// service started is picked up), and an `authorize(headers, capability)` bound to the tenant and to the service's own name (the audience a head-signed value
// may name).
//
//   const authorize = createAuthorizer({ tenant, tenantId, aud: "dispatch" });
//   const checked = authorize(req.headers, "browser.use");   // { ok: true, caller } | { ok: false, status, reason }
//
// `tenant` may be a function, for a service that reloads its tenant file.
import { authorize } from "../tenant/scope.mjs";
import { IDENTITY_KEY_FILE_ENV, KEYRING_FILE_ENV, SIGNING_KEY_FILE_ENV, identityKeyFile, keyringFile, readIdentityKey, readKeyring, readSigningKey, signingKeyFile } from "./identity-key.mjs";

/**
 * What `verifyIdentity` checks with for the tenant a service serves, or null when there is no keyring (every identified request is then refused). The old shared
 * secret is in it only while the keyring still accepts it and this service is given it.
 */
export function readServiceIdentityKey(tenantId, { now = Date.now() } = {}) {
  const ring = readKeyring(process.env[KEYRING_FILE_ENV] ?? keyringFile(tenantId));
  if (!ring) return null;
  const accepted = ring.shared !== null && now / 1000 < ring.shared.until;
  return { tenant: tenantId, keys: ring.keys, shared: accepted ? readDerivationKey(tenantId) : null, updating: accepted };
}

/** The installation's shared secret, which derives the opaque id of an erased account and a plan account's prefix (`identity-key.mjs`); null without it. */
export function readDerivationKey(tenantId) {
  return readIdentityKey(process.env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenantId));
}

/** What `signIdentity` signs with for one of the keys of `SIGNERS` (the one this process is given), or null. */
export function readServiceSigner(tenantId, signer) {
  const held = readSigningKey(process.env[SIGNING_KEY_FILE_ENV] ?? signingKeyFile(tenantId, signer));
  return held && { ...held, tenant: tenantId };
}

/**
 * `tenantId` names the keys and the tenant where `tenant` carries no id; a loaded tenant file's own id wins, since it is what the head signs and a service's
 * directory need not be named after it.
 */
export function createAuthorizer({ tenant, tenantId, aud, now, outsiders }) {
  return (headers, capability) => {
    const current = typeof tenant === "function" ? tenant() : tenant;
    return authorize(headers, { tenant: current, key: readServiceIdentityKey(current?.id ?? tenantId, now ? { now: now() } : {}), aud, outsiders, ...(now ? { now: now() } : {}) }, capability);
  };
}
