// Whose is it: the caller of a host service and the ownership checks every surface
// applies to a record (a run, a gate, a push subscription, a browser profile, a memory bank).
//
// The caller comes from the signed identity header (`identity.mjs`), never from a body, a query or a tool
// argument. A request with no identity is refused, a record belongs to the user it was stamped with, and a record
// with no stamp belongs to nobody (one written before records carried their user is given to the installation's owner
// as its service starts, `../erasure/unowned.mjs`). The identity names the tenant it is for, and only one for the tenant this service serves passes, so every record a service reads for a caller is
// that tenant's.
//
// A refusal is a value, not a throw, so a service answers it with the status it carries and a reason that does
// not say what exists (a record that is not yours is "not found", never "forbidden").
import { IDENTITY_HEADER, PROBE, verifyIdentity } from "../secrets/identity.mjs";
import { normalizeEmail, ownerEmail, canUseConnector, can } from "./capabilities.mjs";
import { notGivableReason } from "./service-servers.mjs";

/** The caller a verified identity stands for. `isOwner` is true for the installation's owner. */
export function callerOf(tenant, identity) {
  // Somebody outside the installation is their account and an address no roster, `owner:` or grant is matched against.
  if (identity?.outside) return { userId: identity.userId, address: identity.address, outside: true, isOwner: false, via: identity.signer === "head" ? "identity" : identity.signer };
  const email = normalizeEmail(identity?.email);
  const isOwner = (email !== "" && email === ownerEmail(tenant)) || (Boolean(tenant?.access?.ownerUserId) && identity?.userId === tenant.access.ownerUserId);
  // `via` names the key where it is not the person's own request: a job's (`skills`, `projects`, `memory`) or `operator`, for the audit.
  const via = identity.signer === "head" || identity.signer === "shared" ? "identity" : identity.signer;
  return { userId: identity.userId, email, isOwner, via, ...(identity.voice ? { voice: identity.voice } : {}), ...(identity.machine ? { machine: identity.machine } : {}), ...(identity.project ? { project: identity.project } : {}), ...(identity.connectors ? { connectors: identity.connectors } : {}) };
}

/**
 * The installation owner's user id: `access.ownerUserId`, else null. For what is the installation's (its health pushes, its usage) and what an
 * earlier release left unstamped; never who a record with no stamp belongs to.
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

/**
 * Who owns a record, from the `userId` it is stamped with: `{ kind: "person", id }`, or null for one that names nobody. The one place the stored
 * field is read as an owner: a team becomes `kind: "team"` here.
 */
export const ownerOf = (userId) => (typeof userId === "string" && userId !== "" ? { kind: "person", id: userId } : null);

/** The person a push about a record stamped `userId` is for, or null when it names none: it then reaches nobody. */
export function recipientOf(userId) {
  if (arguments.length > 1) throw new TypeError("recipientOf takes the stamped userId alone");
  return ownerOf(userId)?.id ?? null;
}

/** The stamp of a new record. A record with no owner is never written. */
export function ownedBy(userId) {
  if (!ownerOf(userId)) throw new Error("a record needs the person it belongs to");
  return { userId };
}

/**
 * The caller of an HTTP request, from its headers.
 * @param {Record<string, unknown>} headers Node's lowercased `req.headers`
 * @param {{ tenant: object, key: object|null, aud?: string|string[], signers?: string[], outsiders?: boolean, now?: number }} ctx `key`: what the service
 *   checks with (`identity-service.mjs`); `signers`: whose signature this door takes, the head's by default, plus the operator's on a check's read;
 *   `outsiders`: the door serves people outside the installation too, and decides nothing about them by the tenant file
 * @returns {{ ok: true, caller: object } | { ok: false, status: 401, reason: string }}
 */
export function callerFromHeaders(headers, { tenant, key, aud, signers = headers?.[PROBE] ? ["head", "operator"] : ["head"], outsiders, now }) {
  const value = headers?.[IDENTITY_HEADER];
  if (value === undefined) return { ok: false, status: 401, reason: "this installation has several users: the request names none" };
  const checked = verifyIdentity(value, key, { aud, signers, outsiders, now });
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

/** What a record is stamped with when `caller` creates it: `{ userId }`; a caller with no id creates none. */
export const stampOf = (caller) => ownedBy(caller?.userId);

/** Whether `caller` owns a record stamped `userId`. A record with no stamp is nobody's. */
export function ownsRecord(caller, userId) {
  // The older shape, with the tenant first, would answer false in silence.
  if (arguments.length > 2) throw new TypeError("ownsRecord takes the caller and the stamped userId");
  const owner = ownerOf(userId);
  return owner !== null && caller?.userId === owner.id;
}

/** The email of the user a server belongs to (`servers[].owner`), lowercase, or null when it is shared. */
export function serverOwner(tenant, serverName) {
  return normalizeEmail((tenant?.servers ?? []).find((s) => s.name === serverName)?.owner) || null;
}

/**
 * Whether `caller` may reach the server (a connector, a browser profile): a server with an owner is that
 * user's alone, whatever role anyone else holds; a shared one is reached by the roles whose `connectors` list
 * it, and by who the head says gets it from a team (`caller.connectors`, from the signed identity) while the file
 * still has it and a team may still be given it. That adds a connector and nothing else: no capability changes.
 */
export function canReachServer(tenant, caller, serverName) {
  const owner = serverOwner(tenant, serverName);
  if (owner) return owner === caller?.email;
  return canUseConnector(tenant, caller?.email, serverName) || fromTeam(tenant, caller, serverName);
}

function fromTeam(tenant, caller, serverName) {
  if (tenant?.features?.teams !== true || !caller?.connectors?.includes(serverName)) return false;
  const server = (tenant.servers ?? []).find((each) => each.name === serverName);
  return server !== undefined && notGivableReason(server) === null;
}
