/**
 * TENANT-ONLY. The calls a delegated voice made that the person decided on a card, each with its line under the subagent's row,
 * which is where they are looked for: the card was answered in this thread.
 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { ContentTypes } from 'librechat-data-provider';
import { useToolContentRequest } from '@librechat/chat/react';
import type { TMessageContentParts } from 'librechat-data-provider';
import { decisionOf, useStoredDecisions } from './decisions';
import { useMessageContext } from '~/Providers/MessageContext';
import DecidedCall from './DecidedCall';

interface ChildCall {
  id?: string;
  name?: string;
  args?: unknown;
  output?: unknown;
  subagent_content?: unknown;
  /** A message: the message card keeps its line. */
  message?: unknown;
}

/** Every call of a subagent's run, those of its own helpers included. */
function callsOf(content: unknown): ChildCall[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return (content as Array<TMessageContentParts | undefined>).flatMap((part) => {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      return [];
    }
    const call = part[ContentTypes.TOOL_CALL] as ChildCall;
    return [call, ...callsOf(call.subagent_content)];
  });
}

export default function DelegatedDecisions({ content }: { content: unknown }): ReactNode {
  const decisions = useStoredDecisions();
  const { messageId } = useMessageContext();
  /** A reloaded thread holds the run as a preview with no calls: ask for it where this message has a decision. */
  const asked = useMemo(
    () => [...decisions.values()].some((rows) => rows.some((row) => row.messageId === messageId)),
    [decisions, messageId],
  );
  useToolContentRequest(asked);
  const decided = callsOf(content).filter(
    (call) =>
      call.id != null && call.message == null && decisionOf(decisions, messageId, call.id) != null,
  );
  return decided.map((call) => (
    <DecidedCall
      key={call.id}
      toolCallId={call.id ?? ''}
      name={call.name ?? ''}
      args={call.args}
      output={call.output}
    />
  ));
}
