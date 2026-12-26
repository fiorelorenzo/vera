// The one list of what the browser guard holds, shared by the shim (`mcp-shim.mjs`), the head's
// chat-approval hook (`chat-approval-hook.mjs`) and the escalation service's decision
// (`escalation/browser-gate-route.mjs`). They must agree: a tool one of them holds and another
// lets through is a call the shim refuses with "the chat will ask" while nothing asks.
//
// Anything that can change the page, the account behind it, or a file on disk. The reads
// (`take_snapshot`, `take_screenshot`, `list_pages`, the console and network tools) are absent
// on purpose: they are Vera's eyes, and gating them would make it useless while
// protecting nothing.

/** The chrome-devtools-mcp tools that act on a page. */
export const PAGE_MUTATING_TOOLS = [
  "click", "drag", "fill", "fill_form", "type_text", "press_key",
  "upload_file", "handle_dialog", "evaluate_script", "navigate_page",
];

/** Not a chrome-devtools-mcp tool; the shim answers it, only on a mount with the secret tools. */
export const SECRET_TOOL = "fill_secret";

/**
 * The calls that can be asked about, which the head's hook puts to the service before they run. A script is only read by
 * the shim and refused there when it could write (`script-reader.mjs`), and a password was typed by the person for the
 * very field it goes into: neither is ever a question.
 */
export const GATED_TOOLS = new Set(PAGE_MUTATING_TOOLS.filter((tool) => tool !== "evaluate_script"));

/** A browser mount is an MCP server named `browser` or `browser-<profile>`. */
export const BROWSER_SERVER = /^browser(?:-[A-Za-z0-9_-]{1,40})?$/;
export const isBrowserMount = (name) => typeof name === "string" && BROWSER_SERVER.test(name);
