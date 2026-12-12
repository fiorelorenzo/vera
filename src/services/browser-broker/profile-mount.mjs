// Which browser mount a Chrome profile is (LOR-638): the one place the two names are tied together, so every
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

/** The shim flag that gives a browser mount `request_handoff` and `end_handoff` for its own profile (LOR-832, `handoff-tools.mjs`). */
export const HANDOFF_TOOLS_FLAG = "--handoff-tools";

/**
 * Whether a stdio browser mount carries `--handoff-tools` among the shim's own flags: the arguments between the shim's path and the `--`
 * that starts the browser server's command. The same word after the `--` is an argument of the browser server, not a switch of the shim.
 * @param {{ transport?: { kind?: string, args?: unknown[] } }} server
 */
export function offersHandoff(server) {
  if (server?.transport?.kind !== "stdio" || !Array.isArray(server.transport.args)) return false;
  const args = server.transport.args.map(String);
  const shim = args.findIndex((arg) => arg.endsWith("browser-guard/mcp-shim.mjs"));
  if (shim < 0) return false;
  const sep = args.indexOf("--", shim + 1);
  return args.slice(shim + 1, sep < 0 ? undefined : sep).includes(HANDOFF_TOOLS_FLAG);
}
