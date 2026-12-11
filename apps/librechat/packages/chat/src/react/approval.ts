import { createElement, createContext, useContext } from 'react';
import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { Agents, TEphemeralAgent, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Family } from './steer/family';

/**
 * The server-owned pending action for one conversation.
 *
 * Kept outside message rendering so the composer and timeline can project the
 * same action without making mounted cards the source of truth. This state is
 * memory-only: reload hydration comes from the stream status endpoint.
 */
export const pendingApprovalActionFamily: Family<Agents.PendingAction | null> = atomFamily(
  (_conversationId: string) => atom<Agents.PendingAction | null>(null),
);

/**
 * Whether the composer's approval panel is expanded, per conversation. The panel is the one
 * place that draws what a paused call will run, so a card elsewhere (the thread's own) reads it
 * to know whether the arguments are on screen.
 */
export const approvalPanelOpenFamily: Family<boolean> = atomFamily((_conversationId: string) =>
  atom(false),
);

/**
 * TENANT-ONLY. Whether the panel is showing the arguments of one paused call right now: it is expanded and
 * the pending action it draws is this action and holds this tool call.
 */
export function isApprovalArgumentsShown(
  panelOpen: boolean,
  pendingAction: Agents.PendingAction | null,
  actionId: string,
  toolCallId: string,
): boolean {
  return (
    panelOpen &&
    pendingAction != null &&
    pendingAction.actionId === actionId &&
    pendingAction.payload.type === 'tool_approval' &&
    pendingAction.payload.action_requests.some((request) => request.tool_call_id === toolCallId)
  );
}

/**
 * TENANT-ONLY. The tool calls whose question a browser card is showing right now, per conversation. A card registers the
 * calls of an action it answers (an action whose every request is a browser call) and takes them back when it
 * goes away. The default review UI stands down for exactly these: a question is never hidden from the default
 * UI unless a mounted card holds it, so a card that fails to draw cannot leave an action nobody can answer.
 */
export const browserBandIdsFamily: Family<readonly string[]> = atomFamily(
  (_conversationId: string) => atom<readonly string[]>([]),
);

/** What the person answered in a browser card, by tool call id. Memory only: the step reads it once the call settles. */
export const browserAnswersFamily: Family<Readonly<Record<string, 'approve' | 'reject'>>> =
  atomFamily((_conversationId: string) => atom<Readonly<Record<string, 'approve' | 'reject'>>>({}));

/** Whether every request of a pending tool approval is held by a browser card, so the default UI has nothing to add. */
export function isActionOwnedByCards(
  pendingAction: Agents.PendingAction | null,
  ownedIds: readonly string[],
): boolean {
  if (pendingAction == null || pendingAction.payload.type !== 'tool_approval') {
    return false;
  }
  const { action_requests: requests } = pendingAction.payload;
  return (
    requests.length > 0 && requests.every((request) => ownedIds.includes(request.tool_call_id))
  );
}

/**
 * True while the composer's review panel is open on this tool-approval action.
 * The panel then owns the decisions and the batch submit, and it overlays the
 * tail of the thread where the live approval card sits, so the thread card
 * steps back to a record of the request until the panel is collapsed.
 * Without a conversation there is no composer, so nothing is presented there.
 */
export function useComposerPresentsApproval(
  conversationId: string | null | undefined,
  actionId: string,
): boolean {
  const key = conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(key));
  const open = useAtomValue(approvalPanelOpenFamily(key));
  return (
    conversationId != null &&
    open &&
    pendingAction?.actionId === actionId &&
    pendingAction.payload.type === 'tool_approval'
  );
}

/** Fields the ordinary chat resume sends so the server can rebuild the paused agent. */
export interface ApprovalResumeFields {
  conversationId: string;
  /** Exact paused generation, when the client has observed it. */
  generationCreatedAt?: number;
  endpoint?: string | null;
  endpointType?: string | null;
  agent_id?: string | null;
  model?: string | null;
  spec?: string | null;
  promptPrefix?: string | null;
  ephemeralAgent?: TEphemeralAgent | null;
}

export type ApprovalResumeCallbacks = {
  onSuccess: () => void;
  onError: (error: unknown) => void;
};

/**
 * Ordinary chat I/O for a tool approval or an ask answer: the conversation fields, the resume
 * request, and the thread an ask answer patches locally. Absent when this view has no live
 * conversation. An explicit resume transport still wins over this host.
 *
 * This is not a member of the steer or stream hosts. Those providers throw when they are
 * missing, and this hook also runs from the composer, a response review, and shared renders,
 * where it must stay inert instead of throwing.
 */
export interface ApprovalResumeHost {
  /** Resume fields for the active conversation, or null when there is nothing to resume. */
  readFields: () => ApprovalResumeFields | null;
  submitToolApproval: (
    body: ApprovalResumeFields & {
      actionId: string;
      decisions: Agents.ToolApprovalResolution[];
      /** The pressed button of a composed approval card; the server reads the decision from the stored card. */
      card?: Agents.ApprovalCardClick;
    },
    callbacks: ApprovalResumeCallbacks,
  ) => void;
  submitAskAnswer: (
    body: ApprovalResumeFields & {
      actionId: string;
      answer?: string;
      answers?: Record<string, string>;
    },
    callbacks: ApprovalResumeCallbacks,
  ) => void;
  /** The thread the ordinary transport may patch after an ask answer. */
  readMessages: () => {
    messages: TMessage[];
    setMessages: (messages: TMessage[]) => void;
  } | null;
}

const ApprovalResumeHostContext = createContext<ApprovalResumeHost | null>(null);

export function ApprovalResumeHostProvider({
  host,
  children,
}: {
  host: ApprovalResumeHost;
  children?: ReactNode;
}): ReactNode {
  return createElement(ApprovalResumeHostContext.Provider, { value: host }, children);
}

export function useApprovalResumeHost(): ApprovalResumeHost | null {
  return useContext(ApprovalResumeHostContext);
}
