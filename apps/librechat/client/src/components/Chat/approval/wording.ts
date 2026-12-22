import {
  isUnreadableApproval,
  readApprovalDecline,
  APPROVAL_SHARED_PAGE,
} from 'librechat-data-provider';
import type { MCPServersListResponse } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';

/** `<tool>_mcp_<server>`: how LibreChat names a tool of an MCP server. */
const MCP_TOOL_NAME = /^.+?_mcp_(.+)$/;

/** `team-memory` -> `team memory`: a server nobody titled still reads as words, never as an id. */
const wordsOf = (id: string): string => id.replace(/[_-]+/g, ' ').trim();

export interface ApprovalWording {
  /** The heading of the card, in plain words. */
  title: string;
  /** What the person reads under it: what is asked, and what it would share. */
  description: string;
}

/**
 * The words of a gated MCP write, in the person's language from the locale keys, or `null` for any other
 * call. The `reason` the server sends is what the model is told, in English with the tool id in it, so it is
 * never shown; the call is named by its server's own title instead, and says when what it saves is shared. One thing is read
 * from it: a call that asks because it could not be read is not called a change.
 */
export function approvalWording(
  toolName: string,
  servers: MCPServersListResponse | undefined,
  localize: ReturnType<typeof useLocalize>,
  reason?: string,
): ApprovalWording | null {
  const serverId = MCP_TOOL_NAME.exec(toolName)?.[1];
  if (serverId == null) {
    return null;
  }
  const server = servers?.[serverId];
  const label = server?.title?.trim() || wordsOf(serverId);
  if (isUnreadableApproval(reason)) {
    return {
      title: localize('com_ui_approval_unreadable_title', { 0: label }),
      description: localize('com_ui_approval_unreadable_text', { 0: label }),
    };
  }
  /** Product patch: a write to a shared project's page says who reads it. */
  if (reason?.includes(APPROVAL_SHARED_PAGE) === true) {
    return {
      title: localize('com_ui_approval_shared_page_title'),
      description: localize('com_ui_approval_shared_page_text'),
    };
  }
  const text = localize('com_ui_approval_write_text', { 0: label });
  return {
    title: localize('com_ui_approval_write_title', { 0: label }),
    description:
      server?.groupMemory === true ? `${text} ${localize('com_ui_approval_group_shared')}` : text,
  };
}

const FILE_TOOL_KEY = {
  create_file: 'com_ui_approval_create_file_text',
  edit_file: 'com_ui_approval_edit_file_text',
} as const;

const MAX_PATH_CHARS = 120;

/** The path a file call names, from its arguments as the card holds them (a JSON text or an object). */
function pathOf(args: string | Record<string, unknown> | undefined): string | undefined {
  let parsed: unknown = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  const path = (parsed as { path?: unknown } | null | undefined)?.path;
  if (typeof path !== 'string' || path.trim() === '') {
    return undefined;
  }
  const text = path.trim();
  return text.length > MAX_PATH_CHARS ? `${text.slice(0, MAX_PATH_CHARS)}…` : text;
}

/**
 * The sentence of a paused `create_file` or `edit_file`, which are not MCP tools: it names the file the call will write, in the
 * person's language, where the `reason` the head stored is what the model was told. `null` for any other call, and for a file call
 * that names no path.
 */
export function fileApprovalWording(
  toolName: string,
  args: string | Record<string, unknown> | undefined,
  localize: ReturnType<typeof useLocalize>,
): string | null {
  const key = FILE_TOOL_KEY[toolName as keyof typeof FILE_TOOL_KEY];
  const path = key == null ? undefined : pathOf(args);
  return key == null || path == null ? null : localize(key, { 0: path });
}

/**
 * What the person reads in place of a stored result that is their own no (`approvalDecline.ts` in the data provider): the
 * line in their language, with what they typed in the card. The stored text is what the model was told, in English, so it
 * is never shown as it is. `null` for any other result.
 */
export function declinedWording(
  output: string,
  localize: ReturnType<typeof useLocalize>,
): string | null {
  const declined = readApprovalDecline(output);
  if (declined == null) {
    return null;
  }
  return declined.note == null
    ? localize('com_ui_approval_declined')
    : localize('com_ui_approval_declined_note', { 0: declined.note });
}
