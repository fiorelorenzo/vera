// A locally managed Cloudflare tunnel on the compose profile. A tunnel created with `cloudflared tunnel create` has a credentials file (the JSON
// that holds its secret) and a routing table the operator keeps; the install does what the operator did by hand: the credentials file is the tenant's
// credential `deploy.ingress.tunnelCredentialsRef`, the tunnel is `deploy.ingress.tunnelId`, and the routing table is rendered here for the tenant's own hostnames
// (`domain` and `domainAliases`), every one to the head. No dashboard step: nothing is set in Cloudflare except the DNS records that point the hostnames at the tunnel.
// With Vera Code installed in a tracker, the tracker's webhook path is routed to the code service instead; the service takes only a small POST.
//
// Pure: the text of `tunnel/config.yml` and the value of `TUNNEL_CRED_CONTENTS`. `render-compose.mjs` writes them.
import { codeWebhook } from "./caddy.mjs";

/** Where the head answers on the box's own loopback (the tunnel container shares the host's network). */
const HEAD = "http://127.0.0.1:3080";

/** The hostnames the tunnel routes: the head's own and its aliases, in that order, once each. */
export function tunnelHostnames(tenant) {
  return [...new Set([tenant.domain, ...(tenant.domainAliases ?? [])].map((h) => h.replace(/\.$/, "")))];
}

/**
 * The routing table cloudflared reads from `/etc/cloudflared/config.yml`: one rule per hostname to the head, and a 404 for any other name that reaches the tunnel (a stray
 * hostname pointed at it cannot reach Vera). The credentials are not here: they reach the container as `TUNNEL_CRED_CONTENTS`.
 *
 * @param {{ domain: string, domainAliases?: string[], deploy: { ingress: { tunnelId: string } } }} tenant
 */
export function renderTunnelConfig(tenant) {
  const lines = [
    "# Rendered by `veractl render` from tenant.yaml (deploy.ingress). Do not edit: the next render replaces it.",
    "# The routing table of a locally managed tunnel: every hostname of the tenant goes to the head. The credentials are not in this file.",
    `tunnel: ${tenant.deploy.ingress.tunnelId}`,
    "no-autoupdate: true",
    "ingress:",
  ];
  const webhook = codeWebhook(tenant);
  for (const hostname of tunnelHostnames(tenant)) {
    // The first rule that matches wins: the one path, then everything else of the hostname.
    for (const path of webhook?.paths ?? []) lines.push(`  - hostname: ${hostname}`, `    path: ^${path}$`, `    service: http://127.0.0.1:${webhook.port}`);
    lines.push(`  - hostname: ${hostname}`, `    service: ${HEAD}`);
  }
  lines.push("  - service: http_status:404", "");
  return lines.join("\n");
}

/**
 * `TUNNEL_CRED_CONTENTS` for a credentials file's text: the JSON as one line. Refused when it is not the credentials file of `tunnelId` (the id is not a
 * secret and is named in the message; no other value is).
 *
 * @param {string} text
 * @param {string} tunnelId
 * @returns {string}
 */
export function tunnelCredentialContents(text, tunnelId) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("it is not JSON: a locally managed tunnel's credential is the credentials file `cloudflared tunnel create` wrote");
  }
  for (const key of ["AccountTag", "TunnelSecret", "TunnelID"]) {
    if (typeof parsed?.[key] !== "string" || !parsed[key]) throw new Error(`it has no ${key}: a locally managed tunnel's credential is the credentials file \`cloudflared tunnel create\` wrote`);
  }
  if (parsed.TunnelID !== tunnelId) throw new Error(`it is the credentials of tunnel ${parsed.TunnelID}, and deploy.ingress.tunnelId is ${tunnelId}`);
  const line = JSON.stringify(parsed);
  // An env file value is wrapped in single quotes so that nothing in it is read as an expansion or a comment; a single quote could not be.
  if (line.includes("'")) throw new Error("it holds a single quote, which an environment file cannot carry");
  return line;
}
