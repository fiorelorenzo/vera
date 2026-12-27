// Whether `access.ownerUserId` is the account of `access.owner`, asked before anything is stamped with it: a record given to an id no account has
// is answered to nobody, and no later start picks it up again.
import { normalizeEmail, ownerEmail } from "../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../tenant/scope.mjs";

/** Why `access.ownerUserId` is not to be trusted, or null. `email` is the address of the head's account with that id, null when there is none. */
export function ownerMismatch(tenant, email) {
  if (email && normalizeEmail(email) === normalizeEmail(ownerEmail(tenant))) return null;
  return `access.ownerUserId (${ownerUserIdOf(tenant)}) is ${email ? "the account of another address than access.owner" : "no account of the head"}: nothing is given to it, correct the tenant file`;
}
