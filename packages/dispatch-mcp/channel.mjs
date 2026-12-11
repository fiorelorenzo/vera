// Where this tenant's dispatch server listens and which file holds its bearer token: both come
// from the tenant file, never from a constant. `DISPATCH_PORT` stays as an override so a test
// starts its own instance next to a live one.
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";

/** `settings` is the tenant's `dispatch:` block (or the runner defaults). */
export function dispatchPort(settings) {
  if (process.env.DISPATCH_PORT === "0") return 0;
  return Number(process.env.DISPATCH_PORT) || settings?.port || 8319;
}

/** The file `credentials.DISPATCH_API_KEY` names (the same one the MCP entries' bearer header reads), or `dispatch.token` in the tenant's own credential directory when it names none. */
export function dispatchTokenFile(tenant, clientsDir = installClientsDir()) {
  const ref = tenant.credentials?.DISPATCH_API_KEY ?? "dispatch.token";
  return resolveCredentialPath(clientsDir, tenant, ref);
}
