// LOR-649: what the artifacts service, the head and the unit renderer all have to agree on. One file, so
// the port and the base URL are derived once.
//
// The service's port is the one in the tenant's `artifacts` server entry (`http://127.0.0.1:<port>/mcp`),
// the same way `pages` and `watch` work, and `DEFAULT_ARTIFACTS_PORT` when a bare values object has no
// tenant. The head reaches the service on that loopback port only to post "he opened it", with the same
// `ARTIFACTS_API_KEY` bearer every other holder uses (it is in the head's env like every declared credential);
// it reads the artifacts themselves from the directory it has mounted.
import { loopbackServerPort } from "./tenant.mjs";

export const DEFAULT_ARTIFACTS_PORT = 8327;
/** The loopback port of the tenant's `artifacts` server entry, or the default. */
export function artifactsPortFor(tenant) {
  const server = tenant?.servers?.find((s) => s.name === "artifacts");
  return (server && loopbackServerPort(server)) || DEFAULT_ARTIFACTS_PORT;
}

/** Where the head serves an artifact: `https://<domain>/artifacts`, the link an agent hands back. */
export const artifactsBaseUrlFor = (tenant) => `https://${tenant.domain}/artifacts`;
