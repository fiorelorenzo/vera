// The servers that are the installation's own services, not connectors. A role's `connectors` list says which of the
// OUTSIDE services a person's assistant may use (Linear, a mailbox, the web); the installation's own services are not on that list,
// because something else already decides who reaches them:
//
//   dispatch                   the `browser.use` capability: what the service still answers is the browser handoffs (and it refuses a call the caller may not make)
//   skills, artifacts          the section of the same name (`capabilities.mjs`, `SECTIONS`)
//   watch, pages, workspace, desktop, escalation, code, planning   nobody is kept out: each keeps one record per person (a plan per project, a desktop per person and voice), so a person
//                              only ever sees what is theirs
//   code-reader                nobody is kept out: it reads the code of the chat's project alone, and the head says who is in it
//
// A browser mount is not on the list either, and is not in this file: it names its owner (`servers[].owner`, required with several
// users), and an owned server is that person's alone whatever any role lists (`canReachServer`, `scope.mjs`), so the list never
// decided it.
//
// Memory is part of the installation too: every server declared `memory: personal | group` is open to every role, because each
// person's archive is theirs alone and the group archive is written only through an approval card. Pure, no I/O. The web search stays a
// connector: a role may leave it out.
import { isBrowserMount } from "../../guard/gated-tools.mjs";

/** What decides who reaches each named service: a capability, a section, or `{}` (nothing: everyone does). `attended`: only in a turn the person wrote (the head, `offeredInTurn`). */
export const SERVICE_GATES = Object.freeze({
  dispatch: Object.freeze({ capability: "browser.use" }),
  escalation: Object.freeze({}),
  watch: Object.freeze({}),
  pages: Object.freeze({}),
  workspace: Object.freeze({}),
  desktop: Object.freeze({ capability: "desktop.use", attended: true }),
  skills: Object.freeze({ section: "skills" }),
  artifacts: Object.freeze({ section: "artifacts" }),
  code: Object.freeze({}),
  "code-reader": Object.freeze({}),
  planning: Object.freeze({}),
});

/** Whether the server is one of the installation's memory mounts (`servers[].memory`), whatever its name. */
export const isMemoryServer = (server) => server?.memory === "personal" || server?.memory === "group";

/** Whether the server is Vera Code's own: `code` is a likely name for somebody else's too, so only the one with this service's bearer is. */
export const isCodeService = (server) => server?.name === "code" && server.auth?.ref === "CODE_API_KEY";

/** Whether the server is the code reader: as with `code`, only the one with this service's bearer is. */
export const isCodeReaderService = (server) => server?.name === "code-reader" && server.auth?.ref === "CODE_READER_API_KEY";

/** Whether the server is the planning service: `planning` is a likely name for somebody else's too, so only the one with this service's bearer is. */
export const isPlanningService = (server) => server?.name === "planning" && server.auth?.ref === "PLANNING_API_KEY";

/** Whether the server is the desktop tools of the workspace service: only the one with the workspace's own bearer is, whatever somebody else calls theirs. */
export const isDesktopService = (server) => server?.name === "desktop" && server.auth?.ref === "WORKSPACE_API_KEY";

/** The gate of an installation service (`{ capability }`, `{ section }` or `{}`), or null for a connector. */
export function serviceGate(server) {
  if (isMemoryServer(server)) return Object.freeze({});
  if ((server?.name === "code" && !isCodeService(server)) || (server?.name === "code-reader" && !isCodeReaderService(server)) || (server?.name === "planning" && !isPlanningService(server)) || (server?.name === "desktop" && !isDesktopService(server))) return null;
  return Object.hasOwn(SERVICE_GATES, server?.name) ? SERVICE_GATES[server.name] : null;
}

/** `{ <server name>: gate }` for the installation services among `servers`: what the head reads from `TENANT_ACCESS`. */
export function serviceGates(servers) {
  const out = {};
  for (const server of servers ?? []) {
    const gate = serviceGate(server);
    if (gate !== null) out[server.name] = gate;
  }
  return out;
}

/** Whether the Settings pickers leave the server out: an installation service or a browser mount is not a connector a role picks. */
export const isOwnService = (server) => serviceGate(server) !== null || isBrowserMount(server?.name);

/**
 * Whether the server answers on the installation's own address and is not one it hosts for a person (`servers[].hosted`: a messaging or a
 * Google account). That is what a service of the installation looks like, one this list does not name yet included, so no connected
 * machine reaches it unless the file says so (`servers[].machines`).
 */
export function isLocalService(server) {
  if (server?.transport?.kind !== "streamable-http" || server.hosted !== undefined) return false;
  let host;
  try {
    host = new URL(server.transport.url).hostname;
  } catch {
    return true;
  }
  // Loopback, the container's name for the host, or a single label: a name of the installation's own network.
  return host === "[::1]" || host === "host.docker.internal" || /^127\./.test(host) || !host.includes(".");
}

/**
 * Why a team cannot be given the server, or null when it can: `owned` (one person's), `service` (part of the installation,
 * reached by what governs it) or `account` (it hosts an account of its own, a mailbox or a messaging one, `servers[].hosted`).
 */
export function notGivableReason(server) {
  if (server?.owner) return "owned";
  if (serviceGate(server) !== null || isBrowserMount(server?.name)) return "service";
  if (server?.hosted !== undefined) return "account";
  return null;
}
