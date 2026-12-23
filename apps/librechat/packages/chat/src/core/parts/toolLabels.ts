import { Constants, splitToolCallName } from 'librechat-data-provider';

/**
 * Shared tool-name parsing + friendly-label mapping used by the main
 * tool-call UI and the subagent ticker. Centralized so the MCP
 * delimiter (`<tool>_mcp_<server>`) and native-tool short names read
 * consistently in every surface that renders tool lifecycle.
 */

/** Translation keys for the friendly names of built-in native tools. */
export type ToolFriendlyNameKey =
  | 'com_ui_tool_name_code'
  | 'com_ui_background_tasks'
  | 'com_ui_tool_name_web_search'
  | 'com_ui_tool_name_image_gen'
  | 'com_ui_tool_name_image_edit'
  | 'com_ui_tool_name_file_search'
  | 'com_ui_tool_name_code_analysis'
  | 'com_ui_tool_name_ask_user_question'
  | 'com_ui_tool_name_create_file'
  | 'com_ui_tool_name_set_memory'
  | 'com_ui_tool_name_edit_file'
  | 'com_ui_tool_name_delete_memory'
  | 'com_ui_skill'
  | 'com_ui_agent'
  | 'com_ui_tool_name_tool_search'
  | 'com_ui_tool_name_read_file';

let toolFriendlyNameKeys: Readonly<Record<string, ToolFriendlyNameKey>> | undefined;

/** Native tool id → translation key for a user-readable short name, built on first use. */
export function getToolFriendlyNameKeys(): Readonly<Record<string, ToolFriendlyNameKey>> {
  toolFriendlyNameKeys ??= {
    execute_code: 'com_ui_tool_name_code',
    run_tools_with_code: 'com_ui_tool_name_code',
    run_tools_with_bash: 'com_ui_tool_name_code',
    bash_tool: 'com_ui_tool_name_code',
    [Constants.CHECK_BACKGROUND_TASK]: 'com_ui_background_tasks',
    web_search: 'com_ui_tool_name_web_search',
    image_gen_oai: 'com_ui_tool_name_image_gen',
    image_edit_oai: 'com_ui_tool_name_image_edit',
    gemini_image_gen: 'com_ui_tool_name_image_gen',
    file_search: 'com_ui_tool_name_file_search',
    code_interpreter: 'com_ui_tool_name_code_analysis',
    retrieval: 'com_ui_tool_name_file_search',
    ask_user_question: 'com_ui_tool_name_ask_user_question',
    create_file: 'com_ui_tool_name_create_file',
    set_memory: 'com_ui_tool_name_set_memory',
    edit_file: 'com_ui_tool_name_edit_file',
    delete_memory: 'com_ui_tool_name_delete_memory',
    skill: 'com_ui_skill',
    read_file: 'com_ui_tool_name_read_file',
    [Constants.SUBAGENT]: 'com_ui_agent',
    tool_search: 'com_ui_tool_name_tool_search',
    generate_picture: 'com_ui_tool_name_image_gen',
  };
  return toolFriendlyNameKeys;
}

export interface ParsedToolName {
  /** Original tool id (unchanged). */
  raw: string;
  /** MCP server name when the tool follows `<tool>_mcp_<server>`, else `''`. */
  mcpServer: string;
  /** Tool-specific name — the `<tool>` half of an MCP id, or the raw
   *  name for native tools. Useful as the "action" label shown in a
   *  code-style badge next to the server name. */
  toolName: string;
  /** Translation key for a user-friendly display name, when the raw
   *  name matches a built-in native tool (web_search, execute_code, …).
   *  Absent for MCP tools and unknown names. */
  friendlyKey?: ToolFriendlyNameKey;
}

/**
 * Split an incoming tool id into its constituent parts:
 *
 *   - `search_code_mcp_github` → `{ mcpServer: 'github', toolName: 'search_code' }`
 *   - `web_search`             → `{ mcpServer: '', toolName: 'web_search', friendlyKey: 'com_ui_tool_name_web_search' }`
 *   - `some_custom_tool`       → `{ mcpServer: '', toolName: 'some_custom_tool' }`
 */
export function parseToolName(
  rawName: string,
  knownServerNames?: readonly string[],
): ParsedToolName {
  if (rawName.includes(Constants.mcp_delimiter)) {
    const [toolName, mcpServer = ''] = splitToolCallName(rawName, knownServerNames);
    return { raw: rawName, mcpServer, toolName };
  }
  const friendlyKey = getToolFriendlyNameKeys()[rawName];
  return {
    raw: rawName,
    mcpServer: '',
    toolName: rawName,
    ...(friendlyKey ? { friendlyKey } : {}),
  };
}

const ACRONYMS: Record<string, true> = {
  api: true,
  id: true,
  pat: true,
  url: true,
  mcp: true,
  oauth: true,
  crm: true,
  ssl: true,
};

/**
 * A machine name as words: `linear-seaview` is "Linear Seaview", `LINEAR_SEAVIEW_API_KEY` is "Linear Seaview API Key". For the
 * places that have only a code (a palette hue, a server with no title of its own), so the page never shows a bare key.
 */
export function readableName(code: string): string {
  const words = code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.length === 0) return code;
  return words
    .map((word) =>
      Object.hasOwn(ACRONYMS, word)
        ? word.toUpperCase()
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
}

/** What a step needs of a connector to name it: the title a person knows it by (`useMCPConnectors`). */
export type ConnectorTitles = ReadonlyMap<string, { title: string }>;

/** A connector's title by the normalized name a tool key carries; its name as words when the connector is not configured, never the machine name. */
export function connectorTitle(server: string, connectors?: ConnectorTitles): string {
  return connectors?.get(server)?.title ?? readableName(server);
}

/**
 * Resolve a tool id to a single user-facing short label. Pure string —
 * use `parseToolName` directly when you need structured parts (e.g. to
 * render a code-style badge for the tool name next to the server).
 *
 *   - MCP tool  → the connector's title (keeps the header summary short)
 *   - Native   → localized friendly name from {@link getToolFriendlyNameKeys}
 *   - Unknown  → raw name
 */
export function getToolDisplayLabel(
  rawName: string,
  localize: (key: ToolFriendlyNameKey) => string,
  knownServerNames?: readonly string[],
  connectors?: ConnectorTitles,
): string {
  const parsed = parseToolName(rawName, knownServerNames);
  if (parsed.mcpServer) return connectorTitle(parsed.mcpServer, connectors);
  if (parsed.friendlyKey) return localize(parsed.friendlyKey);
  return parsed.toolName;
}
