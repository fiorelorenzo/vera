/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The `structuredContent` of the tool calls of the message being rendered (LOR-713). The fork keeps an MCP tool result's
 * `structuredContent` as an attachment of type `structured_content` tied to the call (`toolCallId`); a card that draws
 * from it (the launch card) reads it here by call id, wherever the call is rendered (a lone call, a group, a phase).
 * Provided once at the top of the message's content, like the browser sessions.
 */
import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';
import { STRUCTURED_ATTACHMENT } from './launchModel';

const NONE: ReadonlyMap<string, unknown> = new Map();
const StructuredResultsContext = createContext<ReadonlyMap<string, unknown>>(NONE);

type AttachmentLike =
  | { type?: unknown; toolCallId?: unknown; [key: string]: unknown }
  | null
  | undefined;

/** Call id to structured result, from a message's attachments. Pure. */
export function structuredByCall(
  attachments: ReadonlyArray<AttachmentLike> | undefined,
): ReadonlyMap<string, unknown> {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return NONE;
  }
  const byCall = new Map<string, unknown>();
  for (const attachment of attachments) {
    if (
      attachment != null &&
      attachment.type === STRUCTURED_ATTACHMENT &&
      typeof attachment.toolCallId === 'string' &&
      attachment.toolCallId !== ''
    ) {
      byCall.set(attachment.toolCallId, attachment[STRUCTURED_ATTACHMENT]);
    }
  }
  return byCall.size === 0 ? NONE : byCall;
}

export function StructuredResultsProvider({
  attachments,
  children,
}: {
  attachments: ReadonlyArray<AttachmentLike> | undefined;
  children: ReactNode;
}) {
  const value = useMemo(() => structuredByCall(attachments), [attachments]);
  return (
    <StructuredResultsContext.Provider value={value}>{children}</StructuredResultsContext.Provider>
  );
}

/** The structured result of one tool call of this message, or undefined. */
export function useStructuredResult(callId: string | null | undefined): unknown {
  const byCall = useContext(StructuredResultsContext);
  return callId != null && callId !== '' ? byCall.get(callId) : undefined;
}
