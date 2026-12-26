/**
 * TENANT-ONLY. The messages a paused chat holds, on the Approvals page: the same card as in the thread, answered from here. The
 * chat's run goes on where it paused; its status says what waits and what each call answered.
 */
import { useCallback, useMemo } from 'react';
import { useAtom } from 'jotai';
import { Link } from 'react-router-dom';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { StreamStatusResponse } from '@librechat/chat';
import { AnsweredCard, callOf, itemsOf } from '~/components/Chat/Messages/Send/MessageSends';
import { sendMemoryFamily } from '~/components/Chat/Messages/Send/memory';
import { sendCallsIn } from '~/components/Chat/Messages/Send/model';
import type { SendCall } from '~/components/Chat/Messages/Send/model';
import { sendRequests } from '~/components/Chat/Messages/Send/pause';
import { useGetConvoIdQuery, useGetMessagesByConvoId } from '~/data-provider';

export default function WaitingSends({
  conversationId,
  title,
  status,
}: {
  conversationId: string;
  title: string;
  status: StreamStatusResponse | undefined;
}) {
  const [memory, setMemory] = useAtom(sendMemoryFamily(conversationId));
  const { data: conversation } = useGetConvoIdQuery(conversationId);
  const active = status?.active === true;
  /** Once the run is over its status holds no parts: what each call answered is on the saved reply. */
  const { data: messages } = useGetMessagesByConvoId(conversationId, { enabled: !active });
  const pendingAction = status?.pendingAction ?? null;

  const calls = useMemo(() => {
    const found = new Map<string, SendCall>();
    for (const asked of Object.values(memory.asked)) {
      found.set(asked.id, asked);
    }
    for (const request of sendRequests(pendingAction)) {
      found.set(request.tool_call_id, callOf(request));
    }
    const parts = active
      ? ((status?.aggregatedContent ?? []) as TMessageContentParts[])
      : (messages ?? []).flatMap((message) => message.content ?? []);
    for (const done of parts.flatMap(sendCallsIn)) {
      const call = found.get(done.id);
      if (call != null) {
        found.set(done.id, { ...call, output: done.output, closedAt: done.closedAt });
      }
    }
    return [...found.values()];
  }, [memory.asked, pendingAction, active, status?.aggregatedContent, messages]);

  const startedAt = status?.createdAt;
  const readFields = useCallback(
    () =>
      conversation == null
        ? null
        : {
            conversationId,
            ...(startedAt != null && { generationCreatedAt: startedAt }),
            endpoint: conversation.endpoint,
            endpointType: conversation.endpointType,
            agent_id: conversation.agent_id,
            model: conversation.model,
            spec: conversation.spec,
            promptPrefix: conversation.promptPrefix,
          },
    [conversation, conversationId, startedAt],
  );

  if (calls.length === 0) {
    return null;
  }
  return (
    <div className="mt-3" data-testid="waiting-sends">
      <Link
        to={`/c/${conversationId}`}
        className="text-text-secondary focus-visible:ring-ring-primary inline-flex min-h-11 items-center rounded-md text-sm underline focus-visible:ring-2 focus-visible:outline-none"
      >
        {title}
      </Link>
      <AnsweredCard
        items={itemsOf(calls, pendingAction, memory, active)}
        conversationId={conversationId}
        pendingAction={pendingAction}
        setMemory={setMemory}
        readFields={readFields}
      />
    </div>
  );
}
