// What a tenant's servers may name when the installation has to stand alone (the compose installation). A server is
// reached at an address or started from a path, and either can belong to the box underneath instead of to the install: a loopback
// port served by a unit of the host, `~/.config/...`, a package dropped by hand into the head's data volume. On a box that is
// only Docker none of those exists, so `veractl doctor` names the server that carries one (`checkInstallReach`) before a call
// fails with a connection refused or a missing file.
//
// "In the install" is exact, not a list of places to avoid:
//   - a loopback port is the install's when a service of the project listens on it: the product's own services the tenant's features
//     turn on, the servers the install hosts (`hosted`), the memory gate, a browser container's published port;
//   - a path is the install's when it is inside an image: the head's own tree (`/app/...`: the browser guard, the MCP packages the image
//     carries at `/app/mcp`), `/tmp` and the system directories. The head's data volume (`/app/data`) is not: the install makes it empty
//     and what a person put there is state of that one box;
//   - a name that is not an address (`https://mcp.example.com`) is somebody else's server and is not judged.
import { HINDSIGHT_NETWORK } from "../services/memory-gate/hindsight-compose.mjs";
import { MEMORY_GATE_PORT } from "../services/memory-gate/gate-key.mjs";
import { createdOf } from "../browsers/config.mjs";
import { GWS_USER_SERVER_PORT, OPENWA_PORT, TELEGRAM_PORT, hostedAccounts, hostedOf } from "./hosted-servers.mjs";
import { defaultValues, featuresFromTenant } from "./service-values.mjs";
import { loopbackServerPort } from "./tenant.mjs";
import { liveServers } from "./assignment-tools.mjs";

/** The directories of an image a server may name: the head's tree minus its data volume, the scratch directory and the system's own. */
const IMAGE_ROOTS = ["/app/browser-guard/", "/app/mcp/", "/tmp/", "/usr/", "/bin/", "/sbin/", "/lib/", "/etc/ssl/", "/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/proc/self/"];

/** The head's data volume: filled by hand on one box, empty on a new install. */
const DATA_VOLUME = "/app/data/";

const PRIVATE_V4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^169\.254\./];

/**
 * The loopback ports the install serves, each with what serves it.
 *
 * @param {import("./tenant.mjs").Tenant} tenant
 * @returns {Map<number, string>}
 */
export function installPorts(tenant) {
  const ports = new Map();
  const features = featuresFromTenant(tenant);
  const base = defaultValues().ports;
  const own = (feature, port, label) => {
    if (features[feature] && Number.isInteger(port)) ports.set(port, label);
  };
  const named = (name) => {
    const server = (tenant.servers ?? []).find((s) => s.name === name);
    return server ? loopbackServerPort(server) : undefined;
  };
  own("escalation", base.escalation, "the escalation service");
  own("browser", base.broker, "the browser broker");
  ports.set(base.websearch, "the web search service");
  own("skills", tenant.skills?.port ?? base.skills, "the skills service");
  own("watch", named("watch") ?? base.watch, "the watch service");
  own("pages", named("pages") ?? base.pages, "the pages service");
  own("projects", named("projects") ?? base.projects, "the projects service");
  own("planning", named("planning"), "the planning service");
  // The desktop's tools are a path of the workspace service (no service of their own, so no flag in `features` above); its own line below names the port.
  if (tenant.features?.desktop) ports.set(named("desktop") ?? base.workspace, "the workspace service's desktop tools");
  own("workspace", named("workspace") ?? base.workspace, "the workspace service");
  own("artifacts", named("artifacts") ?? base.artifacts, "the artifacts service");
  own("browserPanel", base.live, "the live browser reader");
  own("settings", tenant.settings?.port ?? base.settings, "the settings service");
  own("code", tenant.code?.port ?? base.code, "the code service");
  own("codeReader", named("code-reader") ?? tenant.codeReader?.port ?? base.codeReader, "the code reader");
  own("memory", MEMORY_GATE_PORT, "the memory gate");
  for (const account of hostedAccounts(tenant)) if (account.port) ports.set(account.port, `the hosted Google account "${account.name}"`);
  // The per-user authorization server (`gws`, profile `gws`): a server declaring `auth.kind: oauth-user` turns it on (`composeEnvContent`).
  if ((tenant.servers ?? []).some((server) => server.auth?.kind === "oauth-user")) ports.set(GWS_USER_SERVER_PORT, "the per-user Google authorization server");
  if (hostedOf(tenant, "openwa").length) ports.set(OPENWA_PORT, "the OpenWA container");
  if (hostedOf(tenant, "telegram").length) ports.set(TELEGRAM_PORT, "the Telegram gate");
  // A browser container's loopback port: the tenant's own voices, and the range a profile made from Settings is given.
  const browser = tenant.containerBrowser;
  if (browser) {
    for (const [voice, config] of Object.entries(browser.voices ?? {})) ports.set(config.port, `the browser container of "${voice}"`);
    const { portFrom: from, portTo: to } = createdOf(browser);
    for (let port = from; port <= to; port++) if (!ports.has(port)) ports.set(port, "a browser profile made in Settings");
  }
  return ports;
}

/** Whether a host name or address is one only the box itself (or its own network) can reach. */
function isThisBox(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0" || host === "host.docker.internal" || host === "host.containers.internal") return true;
  if (/^127\./.test(host)) return true;
  if (PRIVATE_V4.some((pattern) => pattern.test(host))) return true;
  if (/\.(local|lan|internal|home|ts\.net)$/.test(host)) return true;
  // One label with no dot is a name a local resolver or a compose network gives, never the internet's.
  return !host.includes(".") && !host.includes(":");
}

/**
 * One address a server names: `null` when it is fine, the reason when it is not.
 *
 * @param {string} text
 * @param {Map<number, string>} ports
 */
function judgeAddress(text, ports) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || !isThisBox(url.hostname)) return null;
  const port = url.port ? Number(url.port) : url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80;
  // The memory service's own bridge address is the one non-loopback address the install has (the gate and the head's memory page name it).
  if (url.hostname === HINDSIGHT_NETWORK.address) return port === 8888 ? null : `names ${url.hostname}:${port}, an address of this box's network that the install does not serve`;
  if (/^127\./.test(url.hostname) || url.hostname === "localhost") {
    return ports.has(port) ? null : `names ${url.hostname}:${port}, a port outside the install (nothing of the project serves it; the install's are ${[...ports.keys()].sort((a, b) => a - b).join(", ") || "none"})`;
  }
  return `names ${url.hostname}${url.port ? `:${url.port}` : ""}, an address of the box or its network, not of the install`;
}

/** The paths a command line names, with the URLs it also names taken out first. */
function pathsAndUrls(text) {
  const urls = text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)]+/gi) ?? [];
  const rest = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)]+/gi, " ");
  const paths = [...rest.matchAll(/(?:^|[\s"'=:(,;|&])((?:~|\$HOME|\$\{HOME\}|\/)[^\s"'`;|&<>()]*)/g)].map((m) => m[1]);
  return { urls, paths };
}

/** One path a stdio server names: `null` when it is inside the image, the reason when it is not. */
function judgePath(path) {
  if (/^(~|\$HOME|\$\{HOME\})/.test(path)) return `names ${path}, a path of the box's home`;
  if (path === "/") return null;
  if (path.startsWith(DATA_VOLUME)) return `names ${path}, in the head's data volume: a package put there by hand is gone with the volume (the image carries the MCP packages under /app/mcp)`;
  if (IMAGE_ROOTS.some((root) => path === root.replace(/\/$/, "") || path.startsWith(root))) return null;
  return `names the path ${path}, which is not inside the head's image (the install has only /app/browser-guard, /app/mcp and /tmp of its own there)`;
}

/**
 * Every server of the tenant that names something of the box instead of the install.
 *
 * @param {import("./tenant.mjs").Tenant} tenant
 * @returns {{ server: string, reason: string }[]}
 */
export function checkInstallReach(tenant) {
  const ports = installPorts(tenant);
  const found = [];
  for (const server of liveServers(tenant)) {
    const reasons = [];
    if (server.transport.kind === "streamable-http") {
      const reason = judgeAddress(server.transport.url, ports);
      if (reason) reasons.push(reason);
    } else {
      const text = [server.transport.command, ...server.transport.args].join("\n");
      const { urls, paths } = pathsAndUrls(text);
      for (const url of urls) {
        const reason = judgeAddress(url, ports);
        if (reason) reasons.push(reason);
      }
      for (const path of new Set(paths)) {
        const reason = judgePath(path);
        if (reason) reasons.push(reason);
      }
    }
    if (reasons.length) found.push({ server: server.name, reason: [...new Set(reasons)].join("; ") });
  }
  return found;
}
