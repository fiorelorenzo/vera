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
  calendarEvents: /^get_events_mcp_(gws|google)(-.+)?$/,
  stripeList: /^(stripe_api_read|stripe_api_search)_mcp_stripe(-.+)?$/,
  codeReport: /^repo_research_mcp_code-reader$/,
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

/**
 * The text fields each card's parser reads, at any depth. Every other text of a result (a description, a body) is cut before the
 * result is sent; `null` for a card that reads lines of plain text, which goes whole. A parser that reads a new field adds it here.
 */
export const RESULT_CARD_FIELDS: Record<ResultCardKind, ReadonlySet<string> | null> = {
  linearIssues: new Set(
    'assignee id identifier labels name priority status statusType title updatedAt url value'.split(
      ' ',
    ),
  ),
  calendarEvents: null,
  codeReport: null,
  stripeList: new Set(
    'billing_details currency customer customer_email customer_name description discount discounts email id interval name nickname number object plan price product receipt_email status transform_quantity transform_usage usage_type'.split(
      ' ',
    ),
  ),
};

/** What an unread text is cut to, as the shortest a preview leaves a string. */
const UNREAD_CHARS = 8;
/** A `key: value` line of the indented text some tools answer. */
const FIELD_LINE = /^( *(?:- )?([A-Za-z_][A-Za-z0-9_]*): )(.*)$/;

const cutText = (text: string): string =>
  text.length > UNREAD_CHARS + 1 ? `${text.slice(0, UNREAD_CHARS)}…` : text;

/** The text of a result stored as MCP text blocks, else the result as it is. */
export function toolResultText(output: string): string {
  if (!output.startsWith('[')) {
    return output;
  }
  try {
    const blocks = JSON.parse(output) as Array<{ type?: unknown; text?: unknown } | null>;
    return blocks.every((block) => block?.type === 'text' && typeof block.text === 'string')
      ? blocks.map((block) => block?.text as string).join('\n')
      : output;
  } catch {
    return output;
  }
}

function cutValue(value: unknown, key: string, read: ReadonlySet<string>): unknown {
  if (typeof value === 'string') {
    return read.has(key) ? value : cutText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => cutValue(item, key, read));
  }
  if (value == null || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => [field, cutValue(held, field, read)]),
  );
}

/**
 * A card's result with the texts no card reads cut short. The parser of the card gives the same card from it as from the whole.
 * A result of any other shape comes back as it was.
 */
export function cutUnreadFields(kind: ResultCardKind, output: string): string {
  const read = RESULT_CARD_FIELDS[kind];
  if (read == null) {
    return output;
  }
  const text = toolResultText(output).trim();
  let cut: string;
  if (text.startsWith('{')) {
    try {
      cut = JSON.stringify(cutValue(JSON.parse(text), '', read));
    } catch {
      return output;
    }
  } else {
    cut = text
      .split('\n')
      .map((line) => {
        const match = FIELD_LINE.exec(line);
        return match == null || read.has(match[2]) ? line : `${match[1]}${cutText(match[3])}`;
      })
      .join('\n');
  }
  return cut.length < output.length ? cut : output;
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
