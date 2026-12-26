import { Suspense, lazy, useContext } from 'react';
import { useRecoilValue } from 'recoil';
import { DelayedRender } from '@librechat/client';
import type { ReactNode } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { ToolCallIconProps, ToolCallResultCardsProps } from '@librechat/chat/react';
import ToolIcon, { getToolIconType } from '~/components/Chat/Messages/Content/ToolOutput/ToolIcon';
import {
  ToolResultCard,
  ToolResultCardsHoistedContext,
} from '~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard';
import { browserServerOf } from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import { BrowserSessionCards } from '~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions';
import { hasToolResultCard } from '~/components/Chat/Messages/Content/ToolResultCards';
import { parseBrowserReturned } from '~/components/Chat/Messages/Content/Parts/browserReturned';
import BrowserReturned from '~/components/Chat/Messages/Content/BrowserReturned';
import { parsePlanResumed } from '~/components/Chat/Messages/Content/Parts/planResumed';
import PlanResumed from '~/components/Chat/Messages/Content/PlanResumed';
import { useMCPConnectors, resolveConnector } from '~/hooks/MCP';
import { useIsRootAgent } from '~/components/Face';
import { liveFace } from '~/components/Face/live';
import store from '~/store';

/** Lazy: its module carries the markdown renderer, which no page may load at boot. */
const UnfinishedMessage = lazy(() =>
  import('~/components/Chat/Messages/Content/MessageContent').then((module) => ({
    default: module.UnfinishedMessage,
  })),
);

const WorkingRow = liveFace<{ fallback: ReactNode }>(
  (module) => module.WorkingRow,
  ({ fallback }) => <>{fallback}</>,
);

/** A tool call's glyph: the product logo of the connector it went through, else the glyph of its kind. */
export function AppToolIcon({ name, serverName }: ToolCallIconProps) {
  const connectors = useMCPConnectors();
  return (
    <ToolIcon
      type={getToolIconType(name)}
      connector={serverName ? resolveConnector(connectors, serverName) : undefined}
    />
  );
}

/** The structured result card and the browser session cards of one tool call, unless a group already hoisted them. */
export function AppToolResultCards({ name, output, callId, completed }: ToolCallResultCardsProps) {
  const hoisted = useContext(ToolResultCardsHoistedContext);
  if (hoisted) {
    return null;
  }
  const card = completed && hasToolResultCard(name);
  const browser = callId != null && callId !== '' && browserServerOf(name) != null;
  if (!card && !browser) {
    return null;
  }
  return (
    <>
      {card && <ToolResultCard name={name} output={output} callId={callId} />}
      {browser && <BrowserSessionCards anchorIds={[callId]} />}
    </>
  );
}

/** The placeholder under an answer's header: the root voice's working row, else the plain dot. */
export function RootVoiceWorkingRow({ fallback }: { fallback: ReactNode }) {
  const agentId = useRecoilValue(store.conversationByIndex(0))?.agent_id;
  const isRoot = useIsRootAgent(agentId);
  if (!isRoot) {
    return <>{fallback}</>;
  }
  return (
    <div
      data-message-text
      className="flex min-h-[1.25rem] flex-col items-start gap-3 overflow-visible"
    >
      <Suspense fallback={null}>
        <WorkingRow fallback={fallback} />
      </Suspense>
    </div>
  );
}

/** The system line of a turn the head started by itself: a browser handed back, or a plan answered. No hooks, called by the row. */
export function renderBrowserReturned(message: TMessage): ReactNode {
  const returned = parseBrowserReturned(message.text);
  if (returned) {
    return <BrowserReturned returned={returned} />;
  }
  const resumed = parsePlanResumed(message.text);
  return resumed ? <PlanResumed resumed={resumed} /> : null;
}

/** The generic card for a turn that ended unfinished, drawn after a beat so a settling turn never flashes it. */
export function renderUnfinishedNotice(message: TMessage): ReactNode {
  return (
    <Suspense>
      <DelayedRender delay={250}>
        <UnfinishedMessage message={message} />
      </DelayedRender>
    </Suspense>
  );
}
