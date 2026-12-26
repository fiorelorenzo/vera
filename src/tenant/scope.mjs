// Whose is it: the caller of a host service and the ownership checks every surface
// applies to a record (a run, a gate, a push subscription, a browser profile, a memory bank).
//
// The caller comes from the signed identity header (`identity.mjs`), never from a body, a query or a tool
// argument. A request with no identity is refused, a record belongs to the user it was stamped with, and a record
// with no stamp (one written before records carried their user) belongs to the owner. The identity names the tenant
// it is for, and only one for the tenant this service serves passes, so every record a service reads for a caller is
// that tenant's.
//
// A refusal is a value, not a throw, so a service answers it with the status it carries and a reason that does
// not say what exists (a record that is not yours is "not found", never "forbidden").
import { IDENTITY_HEADER, PROBE, verifyIdentity } from "../secrets/identity.mjs";
import { normalizeEmail, ownerEmail, canUseConnector, can } from "./capabilities.mjs";

/** The caller a verified identity stands for. `isOwner` is true for the installation's owner. */
export function callerOf(tenant, identity) {
  const email = normalizeEmail(identity?.email);
  const isOwner = (email !== "" && email === ownerEmail(tenant)) || (Boolean(tenant?.access?.ownerUserId) && identity?.userId === tenant.access.ownerUserId);
  // `via` names the key where it is not the person's own request: a job's (`skills`, `projects`, `memory`) or `operator`, for the audit.
  const via = identity.signer === "head" || identity.signer === "shared" ? "identity" : identity.signer;
  return { userId: identity.userId, email, isOwner, via, ...(identity.voice ? { voice: identity.voice } : {}), ...(identity.machine ? { machine: identity.machine } : {}), ...(identity.project ? { project: identity.project } : {}) };
}

/**
 * The owner's user id: `access.ownerUserId`, else null. A record with no stamp is the owner's, and this is whose
 * devices a push for it goes to.
 */
export function ownerUserIdOf(tenant) {
  return tenant?.access?.ownerUserId ?? null;
}

/**
 * The head user id of the person with this email: the inbox sender that names the email, else the owner's `access.ownerUserId`
 * for the owner's email, else null. How a service that knows a person only by email (the owner of a browser profile) finds
 * whose devices a notification goes to.
 */
export function userIdOfEmail(tenant, email) {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  const sender = (tenant?.inbox?.senders ?? []).find((entry) => normalizeEmail(entry.email) === wanted);
  if (sender) return sender.userId;
  return wanted === ownerEmail(tenant) ? tenant?.access?.ownerUserId ?? null : null;
}

/** The user a record is for: the one it is stamped with, or the owner for an unstamped one (null when that is unknown). */
export const recipientOf = (tenant, userId) => (userId === undefined || userId === null || userId === "" ? ownerUserIdOf(tenant) : userId);

/**
 * The caller of an HTTP request, from its headers.
 * @param {Record<string, unknown>} headers Node's lowercased `req.headers`
 * @param {{ tenant: object, key: object|null, aud?: string|string[], signers?: string[], now?: number }} ctx `key`: what the service checks with
 *   (`identity-service.mjs`); `signers`: whose signature this door takes, the head's by default, plus the operator's on a check's read
 * @returns {{ ok: true, caller: object } | { ok: false, status: 401, reason: string }}
 */
export function callerFromHeaders(headers, { tenant, key, aud, signers = headers?.[PROBE] ? ["head", "operator"] : ["head"], now }) {
  const value = headers?.[IDENTITY_HEADER];
  if (value === undefined) return { ok: false, status: 401, reason: "this installation has several users: the request names none" };
  const checked = verifyIdentity(value, key, { aud, signers, now });
  if (!checked.ok) return { ok: false, status: 401, reason: `identity refused: ${checked.reason}` };
  const caller = callerOf(tenant, checked.identity);
  if (checked.identity.signer === "operator" && !caller.isOwner) return { ok: false, status: 401, reason: "identity refused: this key speaks for the owner alone" };
  return { ok: true, caller };
}

/**
 * `callerFromHeaders` plus the capability check: the one call a service makes before it does anything for a
 * request. A caller without the capability is a 403 with a fixed reason (the capability is named: it is the
 * product's own vocabulary, not a secret).
 * @returns {{ ok: true, caller: object } | { ok: false, status: 401 | 403, reason: string }}
 */
export function authorize(headers, ctx, capability) {
  const checked = callerFromHeaders(headers, ctx);
  if (!checked.ok || capability === undefined) return checked;
  if (!can(ctx.tenant, checked.caller.email, capability)) return { ok: false, status: 403, reason: `this account does not hold ${capability}` };
  return checked;
}

/** What a record is stamped with when `caller` creates it: `{ userId }`, or nothing for a caller with no id. */
export const stampOf = (caller) => (caller?.userId ? { userId: caller.userId } : {});

/** Whether `caller` owns a record stamped `userId`. A record with no stamp is the owner's. */
export function ownsRecord(tenant, caller, userId) {
  if (userId === undefined || userId === null || userId === "") return caller?.isOwner === true;
  return caller?.userId === userId;
}

/** The email of the user a server belongs to (`servers[].owner`), lowercase, or null when it is shared. */
export function serverOwner(tenant, serverName) {
  return normalizeEmail((tenant?.servers ?? []).find((s) => s.name === serverName)?.owner) || null;
}

/**
 * Whether `caller` may reach the server (a connector, a browser profile): a server with an owner is that
 * user's alone, whatever role anyone else holds; a shared one is reached by the roles whose `connectors` list
 * it.
 */
export function canReachServer(tenant, caller, serverName) {
  const owner = serverOwner(tenant, serverName);
  if (owner) return owner === caller?.email;
  return canUseConnector(tenant, caller?.email, serverName);
}
