// Tools a voice gets eagerly without its tenant file naming them. Today one: the listing of the person's browser profiles, so a voice that can
// drive a browser and also reaches the server that lists them (the escalation server; the dispatch server still lists them for a tenant that declares no
// escalation server) is told which profile is signed in to what without a line of it in a
// prompt and without a `tool_search` round trip in front of it. Priced like any eager tool: the ceiling check in `sync-agents.mjs` sees it, and a voice
// it would push over its ceiling fails the sync instead of crossing it.
import { isBrowserMount } from "../../guard/gated-tools.mjs";

/** The key the listing is stored under on an agent: `<tool>_mcp_<server>`, the server's name never being a prefix of it. */
export const PROFILE_LIST_TOOL_KEY = "list_browser_profiles_mcp_escalation";

/** The one tool of the code reader that arrives loaded, so a voice knows it can read the project's code; the rest wait behind `tool_search`. */
export const REPO_DOOR_TOOL_KEY = "repo_tree_mcp_code-reader";

/**
 * The doors the product mounts by itself, loaded on `voice` where they fit under its ceiling: a server nobody wrote in the file never
 * fails a sync for want of room, its door just waits behind `tool_search` with the rest. A key the voice does not mount is dropped with
 * the mounted set it is intersected with.
 * @param {{ servers?: string[] }} voice
 * @returns {string[]}
 */
export const doorKeys = (voice) => ((voice.servers ?? []).includes("code-reader") ? [REPO_DOOR_TOOL_KEY] : []);

/**
 * The tool keys that are eager on `voice` whatever its `eager` list says. A voice opts out by denying the tool on the server that lists it
 * (`deny.escalation`, or `deny.dispatch` on a tenant with no escalation server), which leaves it out of the mounted set the keys are intersected with.
 * @param {{ servers?: string[] }} voice
 * @returns {string[]}
 */
export function autoEagerKeys(voice) {
  const servers = voice.servers ?? [];
  if (!servers.some(isBrowserMount)) return [];
  if (servers.includes("escalation")) return [PROFILE_LIST_TOOL_KEY];
  return [];
}
