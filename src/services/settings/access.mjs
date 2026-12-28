// Who is asking, and what that person may do. The head signs the identity of the signed-in person per request
// (`src/secrets/identity.mjs`); the capabilities come from the tenant file by email (`src/tenant/capabilities.mjs`:
// the owner and the members of the `admin` role hold all of them, a role holds what its `grants` list). Nothing about the
// person comes from the request body.
//
// A request with no identity is refused here even on a one-user installation: every change has an author, and the
// history, the audit trail and an undo are only as good as that name.
import { readFileSync } from "node:fs";
import { keptTenant } from "./tenant-read.mjs";

/** The audience the head signs identities for when it calls this service. */
export const AUDIENCE = "settings";

/**
 * @param {{ tenantFile: string, identityKey: () => object|null }} options `identityKey`: what identities are checked with (`identity-service.mjs`)
 * @returns {Promise<{ identify: (headers: Record<string, unknown>, aud?: string|string[], signers?: string[]) => object, can: (tenant: object|null, email: string|null, capability: string) => boolean }>}
 */
export async function loadAccess({ tenantFile, identityKey }) {
  const scope = await import("../../tenant/scope.mjs");
  const capabilities = await import("../../tenant/capabilities.mjs");
  const { IDENTITY_HEADER } = await import("../../secrets/identity.mjs");

  const tenantNow = () => {
    try {
      return keptTenant(readFileSync(tenantFile, "utf8"));
    } catch {
      return null;
    }
  };

  return {
    can: (tenant, email, capability) => tenant !== null && capabilities.can(tenant, email, capability),
    /**
     * The caller of a request, from its signed identity; `aud` is the audience the identity must name (the head's own is `settings`; a host service
     * forwards what the head signed for it) and `signers` whose signature this route takes (the head's, plus a job's own key on its two reads);
     * `outsiders`: the route serves a person account too (their own keys, and nothing else).
     */
    identify(headers, aud = AUDIENCE, signers, outsiders = false) {
      if (headers[IDENTITY_HEADER] === undefined) return { ok: false, status: 401, reason: "the request names nobody" };
      const tenant = tenantNow();
      const key = identityKey();
      if (!key) return { ok: false, status: 401, reason: "this service has no identity key to verify with" };
      const checked = scope.callerFromHeaders(headers, { tenant: tenant ?? {}, key, aud, signers, outsiders });
      if (!checked.ok) return checked;
      // Somebody outside the installation has an address that matches nothing of its own, on a door that opened itself to them.
      if (checked.caller.outside) return { ok: true, caller: { userId: checked.caller.userId, address: checked.caller.address, outside: true } };
      if (!checked.caller.email) return { ok: false, status: 401, reason: "the identity has no email" };
      // The voice, the project of the chat and a paired machine, when the identity names them: the repositories are reached by them (`repositories.mjs`).
      const { voice, project, machine, via } = checked.caller;
      return { ok: true, caller: { email: checked.caller.email, userId: checked.caller.userId ?? undefined, ...(voice ? { voice } : {}), ...(project ? { project } : {}), ...(machine ? { machine } : {}), ...(via !== "identity" ? { via } : {}) } };
    },
  };
}
