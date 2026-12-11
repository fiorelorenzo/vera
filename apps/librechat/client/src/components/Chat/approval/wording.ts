import { readApprovalDecline } from 'librechat-data-provider';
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
 * never shown; the call is named by its server's own title instead, and says when what it saves is shared.
 */
export function approvalWording(
  toolName: string,
  servers: MCPServersListResponse | undefined,
  localize: ReturnType<typeof useLocalize>,
): ApprovalWording | null {
  const serverId = MCP_TOOL_NAME.exec(toolName)?.[1];
  if (serverId == null) {
    return null;
  }
  const server = servers?.[serverId];
  const label = server?.title?.trim() || wordsOf(serverId);
  const text = localize('com_ui_approval_write_text', { 0: label });
  return {
    title: localize('com_ui_approval_write_title', { 0: label }),
    description:
      server?.groupMemory === true ? `${text} ${localize('com_ui_approval_group_shared')}` : text,
  };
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
