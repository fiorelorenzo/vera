// Which browser mount a Chrome profile is: the one place the two names are tied together, so every
// surface that is handed a profile name (`request_handoff`, `/handoff/<profile>`, a panel tab, a gate) asks the same
// question about whose it is. A browser mount is an MCP server named `browser` (the profile `main`) or
// `browser-<profile>`; the server may carry an `owner` (an email), and then the profile is that person's alone
// (`../../tenant/scope.mjs`, `canReachServer`).
import { isBrowserMount } from "../../../guard/gated-tools.mjs";

/**
 * The profile a browser mount drives: the server's own `identity` (the Chrome profile it acts as; `browser` with identity
 * `personal` drives `personal`) when it has one, else the name rule: `browser` is `main`, `browser-<x>` is `x`.
 * @param {{ name: string, identity?: string }} server
 */
export const profileOfMount = (server) => {
  const identity = typeof server?.identity === "string" ? server.identity.trim() : "";
  return identity || String(server?.name).replace(/^browser-?/, "") || "main";
};

/** The name of the tenant's browser mount that drives `profile`, or null when no mount does. */
export function mountOfProfile(tenant, profile) {
  return (tenant?.servers ?? []).find((server) => isBrowserMount(server.name) && profileOfMount(server) === profile)?.name ?? null;
}

/** The shim flag that gives a browser mount `request_handoff` and `end_handoff` for its own profile (`handoff-tools.mjs`). */
export const HANDOFF_TOOLS_FLAG = "--handoff-tools";

/** The shim flag that gives a browser mount `save_url_to_workspace` and `save_page_pdf_to_workspace` (`workspace-tools.mjs`). The renderer adds it; a tenant file does not write it. */
export const WORKSPACE_TOOLS_FLAG = "--workspace-tools";

/** The shim flag that closes the tabs a turn opens (`guard/mcp-shim.mjs`): the renderer adds it to every browser mount. */
export const TURN_TABS_FLAG = "--turn-tabs";

/**
 * The shim's own flags of a stdio browser mount: the arguments between the shim's path and the `--` that starts the browser server's command (the same word
 * after the `--` is an argument of the browser server, not a switch of the shim). Null for a server that does not run the shim.
 * @param {{ transport?: { kind?: string, args?: unknown[] } }} server
 */
function shimFlags(server) {
  if (server?.transport?.kind !== "stdio" || !Array.isArray(server.transport.args)) return null;
  const args = server.transport.args.map(String);
  const shim = args.findIndex((arg) => arg.endsWith("browser-guard/mcp-shim.mjs"));
  if (shim < 0) return null;
  const sep = args.indexOf("--", shim + 1);
  return args.slice(shim + 1, sep < 0 ? undefined : sep);
}

/** Whether a stdio browser mount carries `--handoff-tools` among the shim's own flags. */
export const offersHandoff = (server) => shimFlags(server)?.includes(HANDOFF_TOOLS_FLAG) === true;

/** Whether the tenant file itself wrote `--workspace-tools` on a mount (it must not: `wantsWorkspaceTools` is what turns it on). */
export const writesWorkspaceFlag = (server) => shimFlags(server)?.includes(WORKSPACE_TOOLS_FLAG) === true;

/**
 * Whether the renderer gives a browser mount the workspace tools: the workspace is on, the mount runs the shim, and at least one voice mounts both it and the `workspace` server.
 * A voice that mounts the browser and not the workspace is refused by the workspace service itself, so a mount several voices share is on for all of them and each is judged there.
 * @param {{ features?: { workspace?: boolean }, voices?: Array<{ servers: string[] }> }} tenant
 */
export function wantsWorkspaceTools(tenant, server) {
  if (tenant?.features?.workspace !== true || shimFlags(server) === null || !isBrowserMount(server.name)) return false;
  return (tenant.voices ?? []).some((voice) => voice.servers.includes(server.name) && voice.servers.includes("workspace"));
}

/** `args` with `flag` among the shim's own flags (right after its path), unchanged when it is there. Never the tenant's own array. */
export function withShimFlag(args, flag) {
  const list = args.map(String);
  const shim = list.findIndex((arg) => arg.endsWith("browser-guard/mcp-shim.mjs"));
  const sep = list.indexOf("--", shim + 1);
  if (shim < 0 || list.slice(shim + 1, sep < 0 ? undefined : sep).includes(flag)) return [...args];
  return [...args.slice(0, shim + 1), flag, ...args.slice(shim + 1)];
}
