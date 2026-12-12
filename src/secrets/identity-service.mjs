// What a host service needs to check a request's identity (LOR-637): the key, read per request (a render that
// creates it after the service started is picked up), and an `authorize(headers, capability)` bound to the tenant
// and to the service's own name (the audience a head-signed value may name).
//
//   const authorize = createAuthorizer({ tenant, tenantId, aud: "dispatch" });
//   const checked = authorize(req.headers, "dispatch.use");   // { ok: true, caller } | { ok: false, status, reason }
//
// `tenant` may be a function, for a service that reloads its tenant file.
import { authorize } from "../tenant/scope.mjs";
import { IDENTITY_KEY_FILE_ENV, identityKeyFile, readIdentityKey } from "./identity-key.mjs";

/** The identity key a service verifies with, or null when there is none (every identified request is then refused). */
export function readServiceIdentityKey(tenantId) {
  return readIdentityKey(process.env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenantId));
}

export function createAuthorizer({ tenant, tenantId, aud, now }) {
  return (headers, capability) =>
    authorize(headers, { tenant: typeof tenant === "function" ? tenant() : tenant, key: readServiceIdentityKey(tenantId), aud, ...(now ? { now: now() } : {}) }, capability);
}
