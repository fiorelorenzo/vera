// How the dispatch service learns how a run's person wants their assignment to ask for approval (LOR-1120). There is ONE place that decides it, the Settings service's
// `GET /v1/approvals` (the signed identity of the person, audience `settings`): their own choice, or the installation's default where they made none, cut to what their role allows
// (`packages/core/approval.mjs`). A run is started with the answer's `effective`; nothing a request, a body or a model said is part of it, and a person reads and sets their own and nobody else's.
//
// The identity is signed here with the installation's identity key the host services already hold, from the user id and email a run's record carries (as `pool-route.mjs` does for the
// pool): never from a request. An answer that cannot be had (the Settings service is down, the key is missing, the answer is not the shape of one) is `null`, and the caller starts the
// run in the strictest mode rather than on a default nobody chose.
import { signIdentity } from "@assistant/core/identity.mjs";
import { credentialReader } from "@assistant/core/credential-reader.mjs";
import { readServiceIdentityKey } from "@assistant/core/identity-service.mjs";
import { APPROVAL_MODES, parseApproval } from "@assistant/core/approval.mjs";
import { DEFAULT_SETTINGS_PORT, SETTINGS_CREDENTIAL } from "@assistant/core/tenant.mjs";

export const APPROVAL_TIMEOUT_MS = 5_000;

/**
 * @param {object} deps
 * @param {() => string} deps.settingsUrl - the Settings service's origin (`http://127.0.0.1:<port>`).
 * @param {() => string} deps.bearer - the key the Settings service wants of its callers (`SETTINGS_API_KEY`).
 * @param {() => string | null} deps.identityKey - the installation's identity key.
 * @param {typeof fetch} [deps.fetch]
 * @param {() => number} [deps.now]
 */
export function createApprovalRoute({ settingsUrl, bearer, identityKey, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
  return {
    /**
     * What the person's assignments are started with, `{ mode, ask, allow, restrictedFolders }`; `null` when the Settings service cannot say, so the run is started in the strictest mode.
     * @param {{ userId: string, email: string, timeoutMs?: number }} person
     */
    async inspect({ userId, email, timeoutMs = APPROVAL_TIMEOUT_MS }) {
      let key = null;
      let token = null;
      try {
        key = identityKey();
        token = bearer();
      } catch {
        // A key that cannot be read is the same answer as no key.
      }
      if (!key || !token) return null;
      const headers = { accept: "application/json", authorization: `Bearer ${token}`, "x-assistant-identity": signIdentity({ uid: userId, email, aud: "settings" }, key, { now: now(), ttlSec: 30 }) };
      let answer;
      try {
        const response = await fetchImpl(`${settingsUrl()}/v1/approvals`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
        answer = response.status === 200 ? await response.json() : null;
      } catch {
        return null;
      }
      const effective = answer?.effective;
      if (!effective || !APPROVAL_MODES.includes(effective.mode)) return null;
      const checked = parseApproval({ ask: effective.ask, allow: effective.allow, restrictedFolders: effective.restrictedFolders });
      if (checked.problem || !checked.value.ask || !checked.value.allow || !checked.value.restrictedFolders) return null;
      return { mode: effective.mode, ask: checked.value.ask, allow: checked.value.allow, restrictedFolders: checked.value.restrictedFolders };
    },
  };
}

/** The route client of this installation: the Settings service on its own loopback port, with the key the head holds and the installation's identity key. */
export function tenantApprovalRoute(tenant, env = process.env) {
  return createApprovalRoute({
    settingsUrl: () => `http://127.0.0.1:${tenant.settings?.port ?? DEFAULT_SETTINGS_PORT}`,
    bearer: () => credentialReader(tenant, env)(SETTINGS_CREDENTIAL),
    identityKey: () => readServiceIdentityKey(tenant.id),
  });
}
