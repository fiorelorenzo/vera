// LOR-641: the reverse proxy of the compose profile's own ingress. `deploy.ingress.kind` `acme` and
// `internal` run Caddy in front of the head: it answers ports 80 and 443 (the only wide binds the
// profile makes), terminates TLS, redirects plain HTTP, and forwards everything to the head on
// loopback. It is the compose profile's counterpart of `deploy/nginx/site.conf.tmpl` (the ec2-nginx
// profile): the same security headers, the same upload ceiling, the same long timeouts for a
// streamed answer, and, for a tenant that runs its own OAuth 2.1 authorization server (an
// `oauth-user` server), the same fixed paths proxied to it.
//
// Pure: it returns the Caddyfile text. `render.mjs` writes it; nothing here talks to Caddy or ACME.

// The authorization server's own fixed routes (docs/servers/gws.md; the same list `site.conf.tmpl` carries).
const GWS_PATHS = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/authorize", "/token", "/register", "/consent", "/oauth2callback", "/attachments/*"];

const HEAD = "127.0.0.1:3080";
const GWS = "127.0.0.1:8780";

/**
 * @param {{ domain: string, deploy?: { ingress?: { kind: string, email?: string } }, servers?: { auth?: { kind?: string } }[] }} tenant
 * @returns {string}
 */
export function renderCaddyfile(tenant) {
  const ingress = tenant.deploy?.ingress ?? { kind: "acme" };
  if (ingress.kind !== "acme" && ingress.kind !== "internal") throw new Error(`caddy: access kind "${ingress.kind}" runs no proxy`);
  const gws = (tenant.servers ?? []).some((server) => server.auth?.kind === "oauth-user");

  const global = [
    "# Rendered by `assistant render` from tenant.yaml (deploy.ingress). Do not edit: the next render replaces it.",
    "{",
    // The admin API would be a second listener, on loopback, that can reload the config: not needed, so off.
    "\tadmin off",
    "\tservers {",
    // A model's answer is streamed for as long as it takes; the default idle limit of a connection would cut one.
    "\t\ttimeouts {",
    "\t\t\tread_header 30s",
    "\t\t\tidle 1h",
    "\t\t}",
    "\t}",
    ...(ingress.kind === "acme" && ingress.email ? [`\temail ${ingress.email}`] : []),
    "}",
    "",
  ];

  const proxyHead = (indent) => [
    `${indent}reverse_proxy ${HEAD} {`,
    // Server-sent events and the realtime socket: flush every write, hold the connection open.
    `${indent}\tflush_interval -1`,
    `${indent}\ttransport http {`,
    `${indent}\t\tread_timeout 1h`,
    `${indent}\t\twrite_timeout 1h`,
    `${indent}\t}`,
    `${indent}}`,
  ];

  const site = [
    `${tenant.domain} {`,
    ...(ingress.kind === "internal" ? ["\ttls internal"] : []),
    "\theader {",
    "\t\tStrict-Transport-Security \"max-age=31536000; includeSubDomains\"",
    // SAMEORIGIN, not DENY: the head shows an artifact in a sandboxed frame of its own origin.
    "\t\tX-Frame-Options \"SAMEORIGIN\"",
    "\t\tX-Content-Type-Options \"nosniff\"",
    "\t\tReferrer-Policy \"strict-origin-when-cross-origin\"",
    "\t\t-Server",
    "\t}",
    // Sized for a 20 MB document upload, as the nginx vhost is.
    "\trequest_body {",
    "\t\tmax_size 20MB",
    "\t}",
    "",
    ...(gws
      ? [
          "\t# The authorization server of an oauth-user server runs in this project; its routes are fixed and are proxied unrewritten.",
          `\t@gws path ${GWS_PATHS.join(" ")}`,
          "\thandle @gws {",
          `\t\treverse_proxy ${GWS}`,
          "\t}",
          "",
        ]
      : []),
    "\thandle {",
    ...proxyHead("\t\t"),
    "\t}",
    "}",
    "",
  ];

  return [...global, ...site].join("\n");
}
