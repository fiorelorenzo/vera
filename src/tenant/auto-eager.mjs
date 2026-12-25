// Tools a voice gets eagerly without its tenant file naming them. The listing of the person's browser profiles, so a voice that can
// drive a browser and also reaches the server that lists them (the escalation server; the dispatch server still lists them for a tenant that declares no
// escalation server) is told which profile is signed in to what without a line of it in a
// prompt and without a `tool_search` round trip in front of it. And the door to planning, `plan_start`, so a voice that may plan knows it
// may. Priced like any eager tool: the ceiling check in `sync-agents.mjs` sees it, and a voice it would push over its ceiling fails the sync
// instead of crossing it.
import { isBrowserMount } from "../../guard/gated-tools.mjs";

/** The key the listing is stored under on an agent: `<tool>_mcp_<server>`, the server's name never being a prefix of it. */
export const PROFILE_LIST_TOOL_KEY = "list_browser_profiles_mcp_escalation";
export const PLAN_START_TOOL_KEY = "plan_start_mcp_planning";

/**
 * The tool keys that are eager on `voice` whatever its `eager` list says. A voice opts out by denying the tool on the server that lists it
 * (`deny.escalation`, or `deny.dispatch` on a tenant with no escalation server), which leaves it out of the mounted set the keys are intersected with.
 * @param {{ servers?: string[] }} voice
 * @returns {string[]}
 */
export function autoEagerKeys(voice) {
  const servers = voice.servers ?? [];
  return [
    ...(servers.some(isBrowserMount) && servers.includes("escalation") ? [PROFILE_LIST_TOOL_KEY] : []),
    // A key of a server the voice does not mount, or one that is not this service, is dropped with the mounted set the keys are intersected with.
    ...(servers.includes("planning") ? [PLAN_START_TOOL_KEY] : []),
  ];
}
