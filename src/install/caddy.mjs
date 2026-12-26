// The reverse proxy of the compose profile's own ingress. `deploy.ingress.kind` `acme` and
// `internal` run Caddy in front of the head: it answers ports 80 and 443 (the only wide binds the
// profile makes), terminates TLS, redirects plain HTTP, and forwards everything to the head on
// loopback. It is the compose profile's counterpart of `deploy/nginx/site.conf.tmpl` (the ec2-nginx
// profile): the same security headers, the same upload ceiling, the same long timeouts for a
// streamed answer, and, for a tenant that runs its own OAuth 2.1 authorization server (an
// `oauth-user` server), the same fixed paths proxied to it.
//
// A second site, the name MCP Apps views are served from (`src/tenant/apps-host.mjs`), answers the head's sandbox page and nothing else: no cookie or
// credential goes through it in either direction, and the page keeps the headers the head sets, which is why it has none of the head site's frame options.
//
// With Vera Code installed in a tracker, the tracker's webhook is the one other thing forwarded: one path, to the code service.
//
// With `acme` and `internal`, plain HTTP redirects the installation's own names and closes the connection for any other, the bare address included, and
// 443 holds certificates for those names alone. `deploy.ingress.address` (`acme`) binds every listener to the addresses named, for a machine where something
// else holds one of the ports elsewhere; unset, the proxy listens on all of them.
//
// `deploy.ingress.kind` `private` is the same proxy behind somebody else's: plain HTTP on the one private address the operator names, for a load balancer that holds the
// certificate. It answers only the listed proxies (and this machine's own checks), and takes the client's address from them alone.
//
// Pure: it returns the Caddyfile text. `render.mjs` writes it; nothing here talks to Caddy or ACME.
import { GITHUB_WEBHOOK_PATH } from "../services/code/github-intake.mjs";
import { WEBHOOK_PATH } from "../services/code/linear-intake.mjs";
import { SANDBOX_PATH, appsSandbox } from "../tenant/apps-host.mjs";
import { listenAddresses } from "../tenant/compose-profile.mjs";

// The authorization server's own fixed routes (docs/develop/servers/gws.md; the same list `site.conf.tmpl` carries).
const GWS_PATHS = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/authorize", "/token", "/register", "/consent", "/oauth2callback", "/attachments/*"];

const HEAD = "127.0.0.1:3080";
const GWS = "127.0.0.1:8780";

/** The paths and loopback port of Vera Code's webhooks, one per kind of tracker installed, or null when none sends one. */
export function codeWebhook({ features, code }) {
  // Jira is polled and sends nothing.
  const hooked = features?.code ? (code?.installations ?? []).filter(({ tracker }) => tracker !== "jira") : [];
  if (!hooked.length) return null;
  const paths = new Set(hooked.map(({ tracker }) => (tracker === "github" ? GITHUB_WEBHOOK_PATH : WEBHOOK_PATH)));
  return { paths: [...paths], port: code.port };
}

/**
 * @param {{ domain: string, deploy?: { ingress?: { kind: string, email?: string, address?: string | string[], acmeCa?: string, appsHost?: string } }, servers?: { auth?: { kind?: string } }[], features?: { code?: boolean }, code?: { port: number, installations: object[] } }} tenant
 * @returns {string}
 */
export function renderCaddyfile(tenant) {
  const ingress = tenant.deploy?.ingress ?? { kind: "acme" };
  if (!["acme", "internal", "private"].includes(ingress.kind)) throw new Error(`caddy: access kind "${ingress.kind}" runs no proxy`);
  const gws = (tenant.servers ?? []).some((server) => server.auth?.kind === "oauth-user");
  const webhook = codeWebhook(tenant);
  const behind = ingress.kind === "private" ? ingress : null;

  const global = [
    "# Rendered by `veractl render` from tenant.yaml (deploy.ingress). Do not edit: the next render replaces it.",
    "{",
    // The admin API would be a second listener, on loopback, that can reload the config: not needed, so off.
    "\tadmin off",
    "\tservers {",
    // A model's answer is streamed for as long as it takes; the default idle limit of a connection would cut one.
    "\t\ttimeouts {",
    "\t\t\tread_header 30s",
    "\t\t\tidle 1h",
    "\t\t}",
    // Read from the right of `X-Forwarded-For`, so what a client wrote there itself is never taken for its address.
    ...(behind ? [`\t\ttrusted_proxies static ${behind.trustedProxies.join(" ")}`, "\t\ttrusted_proxies_strict"] : []),
    "\t}",
    ...(ingress.kind === "acme" && ingress.email ? [`\temail ${ingress.email}`] : []),
    ...(ingress.kind === "acme" && ingress.acmeCa ? [`\tacme_ca ${ingress.acmeCa}`] : []),
    // Every listener, port 80 and HTTP/3's UDP one included.
    ...(ingress.kind === "acme" && ingress.address ? [`\tdefault_bind ${listenAddresses(ingress).join(" ")}`] : []),
    "}",
    "",
  ];

  const proxyHead = (indent, extra = []) => [
    `${indent}reverse_proxy ${HEAD} {`,
    ...extra.map((line) => `${indent}\t${line}`),
    // Server-sent events and the realtime socket: flush every write, hold the connection open.
    `${indent}\tflush_interval -1`,
    // The head trusts one proxy, this one: it is told the client's address, not the balancer's.
    ...(behind ? [`${indent}\theader_up X-Forwarded-For {client_ip}`] : []),
    `${indent}\ttransport http {`,
    `${indent}\t\tread_timeout 1h`,
    `${indent}\t\twrite_timeout 1h`,
    `${indent}\t}`,
    `${indent}}`,
  ];

  const route = [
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
    ...(webhook?.paths ?? []).flatMap((path) => [
      "\t# Vera Code's webhook, which its tracker signs: a POST of this one path reaches the code service, and a small one.",
      `\thandle ${path} {`,
          "\t\t@other not method POST",
          "\t\trespond @other 405",
          "\t\trequest_body {",
          "\t\t\tmax_size 1MB",
          "\t\t}",
          // The matcher reads the path tidied up, and the address is forwarded as written: the service gets this path and no other.
          `\t\trewrite * ${path}`,
          `\t\treverse_proxy 127.0.0.1:${webhook.port}`,
          "\t}",
          "",
    ]),
    "\thandle {",
    ...proxyHead("\t\t"),
    "\t}",
  ];

  const apps = appsSandbox(tenant);
  const sandbox = [
    ...(ingress.kind === "internal" ? ["\ttls internal"] : []),
    "\theader {",
    "\t\tStrict-Transport-Security \"max-age=31536000\"",
    "\t\t-Server",
    "\t}",
    "",
    "\t@page {",
    "\t\tmethod GET HEAD",
    `\t\tpath ${SANDBOX_PATH}`,
    "\t}",
    "\thandle @page {",
    // As for the webhook: the matcher reads the path tidied up, and the head is asked for this one as written. The query stays.
    `\t\trewrite * ${SANDBOX_PATH}`,
    ...proxyHead("\t\t", ["header_up -Cookie", "header_up -Authorization", "header_down -Set-Cookie"]),
    "\t}",
    "\thandle {",
    "\t\trespond 404",
    "\t}",
  ];

  if (!behind) {
    const names = [tenant.domain, ...(apps ? [apps.host] : [])];
    return [
      ...global,
      `${tenant.domain} {`,
      ...route,
      "}",
      "",
      ...(apps ? [`${apps.host} {`, ...sandbox, "}", ""] : []),
      // Written out in place of Caddy's own redirect, which would also send on whatever name or address it was asked for. The certificate
      // authority's HTTP challenge is answered before any of this.
      `${names.map((name) => `http://${name}`).join(", ")} {`,
      "\tredir https://{host}{uri} 308",
      "}",
      "",
      "http:// {",
      "\tabort",
      "}",
      "",
    ].join("\n");
  }

  // `route` keeps the order written: without it Caddy would answer a `handle` before the refusal. A balancer's health check carries the target's address as Host, so the site takes any.
  const site = (name, lines) => {
    const at = lines.indexOf("") + 1;
    return [
      `http://${name}:${behind.port ?? 80} {`,
      `\tbind ${behind.address}`,
      ...lines.slice(0, at),
      "\troute {",
      `\t\t@stranger not remote_ip ${[...behind.trustedProxies, behind.address].join(" ")}`,
      "\t\trespond @stranger 403",
      ...lines.slice(at).map((line) => (line ? `\t${line}` : line)),
      "\t}",
      "}",
      "",
    ];
  };
  return [...global, ...site("", route), ...(apps ? site(apps.host, sandbox) : [])].join("\n");
}
