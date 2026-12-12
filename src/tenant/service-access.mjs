// What a host service that owns per-person documents (the artifacts service, the pages server) asks of the signed
// identity (LOR-637 to LOR-639), in one place so both read it the same way:
//
//   const access = serviceAccess({ aud: "artifacts" });
//   const who = access.authorize(req.headers);           // { ok: true, caller } | { ok: false, status, reason }
//   access.owns(record, who.caller);                      // a record with no `userId` is the owner's
//   { ...fields, ...access.stamp(who.caller) };           // the stamp a new record takes
//
// A request with no identity is a 401, a record belongs to the user it was stamped with, and a record with no stamp belongs to
// `access.owner` (`scope.mjs`). The user comes only from the signed header: never from a body, a query string or a tool argument.
import { loadTenant } from "./tenant.mjs";
import { tenantDir, tenantId as servedTenantId } from "./tenant-dir.mjs";
import { createAuthorizer } from "../secrets/identity-service.mjs";
import { normalizeEmail, ownerEmail } from "./capabilities.mjs";
import { ownerUserIdOf, ownsRecord, stampOf } from "./scope.mjs";

/**
 * @param {object} opts
 * @param {string} opts.aud the audience the head signs for this service (`identityServers` in `access-export.mjs`)
 * @param {object | (() => object | null) | null} [opts.tenant] the tenant, or a function that returns it afresh. Default: the
 *   tenant the process serves (`ASSISTANT_TENANT_DIR` or `ASSISTANT_TENANT`), re-read on each use so an access change shows
 *   without a restart, with the last good copy kept when the file cannot be read; none configured refuses every request
 * @param {string} [opts.tenantId] names the identity key file; default the served tenant's id
 * @param {() => number} [opts.now]
 */
export function serviceAccess({ aud, tenant, tenantId, now }) {
  let last = null;
  const read =
    tenant !== undefined
      ? typeof tenant === "function"
        ? tenant
        : () => tenant
      : () => {
          try {
            last = loadTenant(tenantDir());
          } catch {
            /* no tenant configured, or the file is mid-edit: keep the last one that loaded */
          }
          return last;
        };
  const idOf = () => {
    try {
      return tenantId ?? servedTenantId();
    } catch {
      return undefined;
    }
  };
  return {
    authorize: (headers) => createAuthorizer({ tenant: read, tenantId: idOf(), aud, now })(headers),
    /**
     * The caller of a request that presented the service's operator key (a second bearer a service may hold for the tools of the
     * box's operator, whose static config cannot carry a signed identity): the installation's owner, with the owner's head id when
     * the tenant knows it (`access.ownerUserId`), so a record it stamps and one the head stamped for the owner are both the
     * owner's. No owner configured: refused.
     */
    operator: () => {
      const current = read();
      const email = normalizeEmail(ownerEmail(current));
      if (!email) return { ok: false, status: 401, reason: "this installation has no owner for the operator key to act as" };
      return { ok: true, caller: { userId: ownerUserIdOf(current), email, isOwner: true, via: "operator" } };
    },
    owns: (record, caller) => ownsRecord(read(), caller, record?.userId),
    stamp: (caller) => stampOf(caller),
  };
}
