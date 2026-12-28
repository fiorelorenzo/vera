// What a host service that owns per-person documents (the artifacts service, the pages server) asks of the signed
// identity, in one place so both read it the same way:
//
//   const access = serviceAccess({ aud: "artifacts" });
//   const who = access.authorize(req.headers);           // { ok: true, caller } | { ok: false, status, reason }; a second argument is a capability asked of them
//   access.owns(record, who.caller);                      // a record with no `userId` is nobody's
//   { ...fields, ...access.stamp(who.caller) };           // the stamp a new record takes
//
// A request with no identity is a 401, a record belongs to the user it was stamped with, and a record with no stamp belongs to
// nobody (`scope.mjs`). The user comes only from the signed header: never from a body, a query string or a tool argument.
import { fileSettings } from "./settings-reader.mjs";
import { tenantDir, tenantId as servedTenantId } from "./tenant-dir.mjs";
import { createAuthorizer } from "../secrets/identity-service.mjs";
import { normalizeEmail, ownerEmail } from "./capabilities.mjs";
import { ownerUserIdOf, ownsRecord, stampOf } from "./scope.mjs";

/**
 * @param {object} opts
 * @param {string} opts.aud the audience the head signs for this service (`identityServers` in `access-export.mjs`)
 * @param {object | (() => object | null) | null} [opts.tenant] the tenant, or a function that returns it afresh. Default: the
 *   tenant the process serves (`VERA_TENANT_DIR` or `VERA_TENANT`) through `fileSettings` (`settings-reader.mjs`), so an access
 *   change shows without a restart; none configured refuses every request
 * @param {string} [opts.tenantId] names the identity key file; default the served tenant's id
 * @param {() => number} [opts.now]
 * @param {boolean} [opts.outsiders] the door serves somebody outside the installation too, and decides nothing about them by the tenant file
 */
export function serviceAccess({ aud, tenant, tenantId, now, outsiders }) {
  const read =
    tenant !== undefined
      ? typeof tenant === "function"
        ? tenant
        : () => tenant
      : fileSettings(tenantDir).current;
  const idOf = () => {
    try {
      return tenantId ?? servedTenantId();
    } catch {
      return undefined;
    }
  };
  return {
    authorize: (headers, capability) => createAuthorizer({ tenant: read, tenantId: idOf(), aud, now, outsiders })(headers, capability),
    /**
     * The caller of a request that presented the service's operator key (a second bearer a service may hold for the tools of the
     * box's operator, whose static config cannot carry a signed identity): the installation's owner, with the owner's head id
     * (`access.ownerUserId`), so a record it stamps and one the head stamped for the owner are both the owner's. While the id
     * is not known it reads and creates nothing. No owner configured: refused.
     */
    operator: () => {
      const current = read();
      const email = normalizeEmail(ownerEmail(current));
      if (!email) return { ok: false, status: 401, reason: "this installation has no owner for the operator key to act as" };
      return { ok: true, caller: { userId: ownerUserIdOf(current), email, isOwner: true, via: "operator" } };
    },
    owns: (record, caller) => ownsRecord(caller, record?.userId),
    stamp: (caller) => stampOf(caller),
  };
}
