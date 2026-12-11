// Tools a voice gets eagerly without its tenant file naming them (LOR-776). Today one: the listing of the person's browser profiles, so a voice that can
// drive a browser and also reaches the dispatch server (where that listing lives) is told which profile is signed in to what without a line of it in a
// prompt and without a `tool_search` round trip in front of it. Priced like any eager tool: the ceiling check in `sync-agents.mjs` sees it, and a voice
// it would push over its ceiling fails the sync instead of crossing it.
import { isBrowserMount } from "../browser-guard/gated-tools.mjs";

/** The key the listing is stored under on an agent: `<tool>_mcp_<server>`, the dispatch server's name never being a prefix of it. */
export const PROFILE_LIST_TOOL_KEY = "list_browser_profiles_mcp_dispatch";

/**
 * The tool keys that are eager on `voice` whatever its `eager` list says. A voice opts out by denying the tool on the dispatch server
 * (`deny.dispatch`), which leaves it out of the mounted set the keys are intersected with.
 * @param {{ servers?: string[] }} voice
 * @returns {string[]}
 */
export function autoEagerKeys(voice) {
  const servers = voice.servers ?? [];
  return servers.includes("dispatch") && servers.some(isBrowserMount) ? [PROFILE_LIST_TOOL_KEY] : [];
}
