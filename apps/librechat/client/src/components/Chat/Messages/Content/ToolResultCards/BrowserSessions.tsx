import { createContext, useContext, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { ChatContext } from '~/Providers/ChatContext';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { BrowserSessionCard } from './BrowserSessionCard';
import { BrowserSessionLine } from './BrowserSessionLine';
import { CardErrorBoundary } from './ToolResultCard';
import { browserSessions } from './browserSessions';
import type { BrowserSession } from './browserSessions';

interface BrowserSessionsValue {
  sessions: BrowserSession[];
  /** The message is the one still streaming. */
  streaming: boolean;
}

/**
 * The browser sessions of the message being rendered. Provided once at the top of the message's content, so a
 * phase, a tool group or a lone call anywhere below can draw the card of a session anchored in it.
 */
const BrowserSessionsContext = createContext<BrowserSessionsValue | null>(null);

export function BrowserSessionsProvider({
  content,
  isSubmitting,
  children,
}: {
  content: ReadonlyArray<TMessageContentParts | undefined | null> | undefined;
  isSubmitting: boolean;
  children: ReactNode;
}) {
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const pendingRequests =
    pendingAction?.payload.type === 'tool_approval'
      ? pendingAction.payload.action_requests
      : undefined;
  const computed = useMemo<BrowserSessionsValue>(
    () => ({
      sessions: browserSessions(content, { isSubmitting, pendingRequests }),
      streaming: isSubmitting,
    }),
    [content, isSubmitting, pendingRequests],
  );
  /** No browser call in the message is the common case, and it must not push a new value at every consumer per delta. */
  const previous = useRef(computed);
  const value =
    computed.sessions.length === 0 &&
    previous.current.sessions.length === 0 &&
    previous.current.streaming === computed.streaming
      ? previous.current
      : computed;
  previous.current = value;
  return (
    <BrowserSessionsContext.Provider value={value}>{children}</BrowserSessionsContext.Provider>
  );
}

function SessionCards({ sessions, streaming }: { sessions: BrowserSession[]; streaming: boolean }) {
  /** With the live browser panel the profile is one line in the chat, and the panel holds the rest. */
  const live = useContext(BrowserLiveContext);
  return (
    <>
      {sessions.map((session) => (
        <CardErrorBoundary key={session.server}>
          {live != null ? (
            <BrowserSessionLine session={session} />
          ) : (
            <BrowserSessionCard session={session} streaming={streaming} />
          )}
        </CardErrorBoundary>
      ))}
    </>
  );
}

/**
 * The cards (or, with the live browser panel, the lines) of every browser session whose anchor call is one of `anchorIds`. A renderer of tool calls (a phase, a
 * group, a lone call) passes the ids of the calls it draws, outside its fold, and gets back the cards anchored in
 * it: a session has exactly one anchor call, so it is drawn exactly once wherever that call is rendered. A card
 * that throws while drawing draws nothing and leaves the message as it was.
 */
export function BrowserSessionCards({ anchorIds }: { anchorIds: readonly string[] }) {
  const value = useContext(BrowserSessionsContext);
  if (value == null || anchorIds.length === 0) {
    return null;
  }
  const sessions = value.sessions.filter(
    (session) => session.anchorId != null && anchorIds.includes(session.anchorId),
  );
  return <SessionCards sessions={sessions} streaming={value.streaming} />;
}

/** The card of one profile's session in this message, for a surface that embeds it (`vera.BrowserSession`). */
export function BrowserSessionOfProfile({ profile }: { profile: string }) {
  const value = useContext(BrowserSessionsContext);
  if (value == null) {
    return null;
  }
  const sessions = value.sessions.filter((session) => session.server === profile);
  return <SessionCards sessions={sessions} streaming={value.streaming} />;
}
