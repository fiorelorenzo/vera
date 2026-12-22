/**
 * TENANT-ONLY. The tool calls a chat draws something from without the person opening them. A conversation loads with long arguments and
 * results cut to a preview (`toolCallPreviews`); what is listed here reaches the page as the drawing needs it. The server's previews and
 * the page's cards both read this file, so a card added here is whole after a reload, and one not added here is never drawn.
 */
import { PRESENT_TOOL_NAME } from './a2ui/present';
import { Constants } from './config';

/** Cards drawn from a call's arguments: the surface a voice presented, and the card it replaced. */
export const ARGS_CARD_TOOLS: ReadonlySet<string> = new Set([PRESENT_TOOL_NAME, 'present_card']);

/** Cards drawn from a call's result, by mounted tool name (`<tool>_mcp_<server>`): the result goes whole. */
export const RESULT_CARD_TOOLS = {
  linearIssues: /^(ListIssues|list_issues|list_my_issues)_mcp_linear(-.+)?$/,
  calendarEvents: /^get_events_mcp_gws(-.+)?$/,
  stripeList: /^(stripe_api_read|stripe_api_search)_mcp_stripe(-.+)?$/,
} as const;

/** The longest result a card reads; a longer one draws nothing, so it is not worth sending whole. */
export const MAX_CARD_OUTPUT_CHARS = 1_000_000;

export type ResultCardKind = keyof typeof RESULT_CARD_TOOLS;

export function resultCardKind(name: unknown): ResultCardKind | null {
  if (typeof name !== 'string') {
    return null;
  }
  const kinds = Object.keys(RESULT_CARD_TOOLS) as ResultCardKind[];
  return kinds.find((kind) => RESULT_CARD_TOOLS[kind].test(name)) ?? null;
}

/** Whether an MCP server name is one of the agent's Chrome profiles. */
export function isBrowserServer(server: unknown): boolean {
  return typeof server === 'string' && (server === 'browser' || server.startsWith('browser-'));
}

export function isBrowserTool(name: unknown): boolean {
  if (typeof name !== 'string') {
    return false;
  }
  const at = name.lastIndexOf(Constants.mcp_delimiter);
  return at > 0 && isBrowserServer(name.slice(at + Constants.mcp_delimiter.length));
}

/** What the browser card reads at the end of a result: the list of tabs, and the line naming the picture taken. */
export const BROWSER_PAGES_HEADER = '## Pages';
export const BROWSER_FRAME_LINE = /(?:^|\n)frame: ([0-9a-f]{32})(?: page: (\d{1,6}))?\s*$/;
