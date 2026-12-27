// The doctor's `openid` row, alone in a file so the Settings service can ask it after a change to the OAuth client without loading the rest of the doctor.
import { join } from "node:path";
import { credentialAad, readCredential } from "../../secrets/vault.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF, oidcIssuer } from "../../tenant/tenant.mjs";
import { UNSET_VALUE } from "../../install/secrets.mjs";

/**
 * Whether Entra still takes the client secret, asked with a client-credentials grant (no person, no permission needed). Only Entra's own
 * "this client or secret is not right" (`invalid_client`) says no: any other answer says nothing about the secret.
 */
async function entraSecretHolds(tenant, tokenEndpoint, fetchFn, { clientsDir, env }) {
  const read = (ref) => readCredential(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]), { aad: credentialAad(tenant.id, ref), tenant, env }).trim();
  const [clientId, clientSecret] = OIDC_CREDENTIAL_REFS.map(read);
  const res = await fetchFn(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, scope: "https://graph.microsoft.com/.default" }).toString(),
  });
  if (res.ok) return true;
  const body = await res.json().catch(() => ({}));
  return body.error !== "invalid_client";
}

/**
 * `auth.kind: oidc` only: the three credentials the head signs in with are there (the client id, the client secret and the session secret: without the last the head
 * does not configure OpenID at all, which is a login page with no button), then the provider's own discovery document is fetched and its issuer must be the one the
 * tenant names (the head refuses a provider whose document says another). The reason carries the redirect address the OAuth client must list, so a client made with another
 * one (the usual mistake) is read off this row. Not applicable to any other `auth.kind`, same "skipped, not applicable" convention `checkServer` uses for a non-header-auth
 * server. A network failure skips rather than fails: the provider is third-party infrastructure this deployment does not control, unlike `checkDoor`'s own domain.
 * What it cannot prove: that the client id and secret are the provider's (only a sign-in does), which is why the reason names where to look.
 */
export async function checkOpenIdConfig(tenant, fetchFn = fetch, { clientsDir = installClientsDir(), env = process.env } = {}) {
  if (tenant.auth.kind !== "oidc") return { name: "openid", status: "skipped", reason: "auth.kind is not oidc" };
  const redirect = `https://${tenant.domain}/oauth/openid/callback`;
  const unreadable = [];
  const notSet = [];
  for (const ref of [...OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF]) {
    try {
      const value = readCredential(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]), { aad: credentialAad(tenant.id, ref), tenant, env });
      if (value.trim() === "") unreadable.push(`${ref} is empty`);
      else if (value.trim() === UNSET_VALUE) notSet.push(ref);
    } catch (err) {
      unreadable.push(`${ref} has no readable file (${err.code ?? err.message})`);
    }
  }
  if (unreadable.length > 0) return { name: "openid", status: "fail", code: "credentials", reason: `${[...unreadable, ...notSet.map((ref) => `${ref} is not set yet`)].join("; ")}: the head shows no sign-in button until all three are set` };
  // An installation made before the person had the OAuth client keeps a marker for it (`install.mjs`) and is finished in Settings: that is a state to report, not a failed install.
  if (notSet.length > 0) return { name: "openid", status: "skipped", reason: `${notSet.join(" and ")} not set yet: add ${notSet.length > 1 ? "them" : "it"} in Settings, where the OAuth client's redirect address is ${redirect}` };
  const issuer = oidcIssuer(tenant.auth);
  try {
    const res = await fetchFn(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
    if (!res.ok) return { name: "openid", status: "skipped", reason: `discovery document answered ${res.status}` };
    const config = await res.json();
    if (!config.authorization_endpoint) return { name: "openid", status: "skipped", reason: "discovery document has no authorization_endpoint" };
    if (typeof config.issuer === "string" && config.issuer.replace(/\/+$/, "") !== issuer.replace(/\/+$/, "")) {
      return { name: "openid", status: "fail", code: "issuer", reason: `the provider's discovery document names the issuer ${config.issuer}, not ${issuer}: the head refuses it; set auth.issuer (or tenantId) to what the provider says` };
    }
    if (tenant.auth.provider === "entra" && config.token_endpoint && !(await entraSecretHolds(tenant, config.token_endpoint, fetchFn, { clientsDir, env }))) {
      return { name: "openid", status: "fail", code: "secret", reason: "Microsoft Entra refuses the client secret: it is wrong or has expired. Make a new one under Certificates and secrets and set it in Settings" };
    }
    return { name: "openid", status: "pass", reason: `${config.authorization_endpoint}; the OAuth client must list the redirect address ${redirect}` };
  } catch (err) {
    return { name: "openid", status: "skipped", reason: `openid-configuration unreachable: ${err.message}` };
  }
}
