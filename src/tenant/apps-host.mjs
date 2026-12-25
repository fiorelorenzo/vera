// The second name of an installation: the origin an MCP App's sandbox page is served from, apart from the head's (`docs/decisions.md`, "An App's view gets
// its own name under the head's"). One place says which name it is and whether the head turns MCP Apps on; the proxy, the head's two rendered files and
// `doctor` ask it.
import { isIP } from "node:net";

/** The one path of the head that the second name answers: the fork's sandbox proxy page. */
export const SANDBOX_PATH = "/api/mcp/sandbox";

/** Whether `text` is a hostname (no scheme, port or path). */
export const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

/**
 * `host` is the name the sandbox page is served on: `deploy.ingress.appsHost`, else `apps.<domain>`. `on` is whether the head is pointed at it: the
 * installation's own proxy holds the certificate (`acme`, `internal`), or the operator named the host, which says their balancer or proxy serves it
 * (`private`, `none`). Null where there can be none: a tunnel, or a head reached by an address rather than a name.
 *
 * @param {{ domain: string, deploy?: { ingress?: { kind?: string, appsHost?: string } } }} tenant
 * @returns {{ host: string, on: boolean } | null}
 */
export function appsSandbox(tenant) {
  const ingress = tenant.deploy?.ingress;
  const kind = ingress?.kind ?? "acme";
  if (kind === "tunnel") return null;
  const domain = tenant.domain.replace(/\.$/, "");
  const host = ingress?.appsHost ?? (!isIP(domain) && HOSTNAME.test(domain) ? `apps.${domain}` : null);
  if (host === null) return null;
  return { host, on: ingress?.appsHost !== undefined || kind === "acme" || kind === "internal" };
}
