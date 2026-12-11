// LOR-636: who is asking, and what that person may do. The head signs the identity of the signed-in person per request
// (`packages/core/identity.mjs`); the capabilities come from the tenant file by email (`packages/core/capabilities.mjs`:
// the owner and the members of the `admin` role hold all of them, a role holds what its `grants` list). Nothing about the
// person comes from the request body.
//
// A request with no identity is refused here even on a one-user installation: every change has an author, and the
// history, the audit trail and an undo are only as good as that name.
import { readFileSync } from "node:fs";
import { parseTenantText } from "@assistant/core/tenant.mjs";

/** The audience the head signs identities for when it calls this service. */
export const AUDIENCE = "settings";

/**
 * @param {{ tenantFile: string, identityKey: string|(() => string|null) }} options
 * @returns {Promise<{ identify: (headers: Record<string, unknown>) => object, can: (tenant: object|null, email: string|null, capability: string) => boolean }>}
 */
export async function loadAccess({ tenantFile, identityKey }) {
  const scope = await import("@assistant/core/scope.mjs");
  const capabilities = await import("@assistant/core/capabilities.mjs");
  const { IDENTITY_HEADER } = await import("@assistant/core/identity.mjs");

  const tenantNow = () => {
    try {
      return parseTenantText(readFileSync(tenantFile, "utf8"), "tenant.yaml");
    } catch {
      return null;
    }
  };

  return {
    can: (tenant, email, capability) => tenant !== null && capabilities.can(tenant, email, capability),
    identify(headers) {
      if (headers[IDENTITY_HEADER] === undefined) return { ok: false, status: 401, reason: "the request names nobody" };
      const tenant = tenantNow();
      const key = typeof identityKey === "function" ? identityKey() : identityKey;
      if (!key) return { ok: false, status: 401, reason: "this service has no identity key to verify with" };
      const checked = scope.callerFromHeaders(headers, { tenant: tenant ?? {}, key, aud: AUDIENCE });
      if (!checked.ok) return checked;
      if (!checked.caller.email) return { ok: false, status: 401, reason: "the identity has no email" };
      return { ok: true, caller: { email: checked.caller.email, userId: checked.caller.userId ?? undefined } };
    },
  };
}
