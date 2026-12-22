/**
 * TENANT-ONLY. A composed approval card wired to the head's approval machinery: it declares its call to the batch the way
 * the review panel's card does, records the decision a pressed button maps to, and submits with the pressed button's name so the
 * server reads the decision from its own stored record (docs/write-approval-gate.md, rule 3). The facts band is the card's own; the
 * call's arguments, drawn by the review panel's preview, sit behind "Show the arguments".
 */
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { buildApprovalPreview } from '@librechat/chat';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { ArgumentsPreview } from '~/components/Chat/approval/ArgumentsPreview';
import SecondReadLine from '~/components/Chat/approval/SecondReadLine';
import ToolIcon, { getToolIconType } from '~/components/Chat/Messages/Content/ToolOutput/ToolIcon';
import {
  useApprovalContext,
  useResumeSubmit,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import { resolveConnector, useMCPConnectors } from '~/hooks/MCP';
import { useLocalize } from '~/hooks';
import ActionCard from './ActionCard';
import { useDrawnCardClaim } from './drawnCards';
import { cardState, decisionForButton } from './model';
import type { SubmitStatus } from './model';

/** The server id of `<tool>_mcp_<server>`: the connector whose logo heads the card. */
const serverIdOf = (toolName: string): string | undefined => {
  const at = toolName.indexOf(Constants.mcp_delimiter);
  return at > 0 ? toolName.slice(at + Constants.mcp_delimiter.length) : undefined;
};

export default function ComposedApprovalCard({
  card,
  actionId,
  toolCallId,
  compact = false,
}: {
  card: Agents.ApprovalCard;
  actionId: string;
  toolCallId: string;
  compact?: boolean;
}) {
  const localize = useLocalize();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  /** The composer points to this card only while it is mounted: a card nobody can see must not hold the question. */
  useDrawnCardClaim(conversationId, card.id);
  const connectors = useMCPConnectors();
  const { setDecision, getStatus, registerToolCall, unregisterToolCall, isReady } =
    useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const [pressedId, setPressedId] = useState<string | null>(null);
  const decidedAt = useRef<Date | undefined>(undefined);

  useEffect(() => {
    registerToolCall(actionId, toolCallId);
    return () => unregisterToolCall(actionId, toolCallId);
  }, [registerToolCall, unregisterToolCall, actionId, toolCallId]);

  const request =
    pendingAction?.actionId === actionId && pendingAction.payload.type === 'tool_approval'
      ? pendingAction.payload.action_requests.find((entry) => entry.tool_call_id === toolCallId)
      : undefined;
  const preview = useMemo(
    () => (request != null ? buildApprovalPreview(request) : null),
    [request],
  );
  const toolName = request?.name ?? '';
  const serverId = serverIdOf(toolName);
  const logo = (
    <ToolIcon
      type={getToolIconType(toolName)}
      connector={serverId != null ? resolveConnector(connectors, serverId) : undefined}
    />
  );

  const status = getStatus(actionId) as SubmitStatus;
  const pressed = card.buttons.find((button) => button.id === pressedId);
  const state = cardState(status, pressed);
  if (state === 'done' || state === 'declined') {
    decidedAt.current ??= new Date();
  }

  const press = (button: Agents.ApprovalCardButton) => {
    if (status === 'submitting' || status === 'submitted' || status === 'expired') {
      return;
    }
    setPressedId(button.id);
    setDecision(actionId, toolCallId, decisionForButton(button, toolCallId));
    if (isReady(actionId)) {
      submitToolApproval(actionId, { id: card.id, buttonId: button.id });
    }
  };

  return (
    <ActionCard
      card={card}
      state={state}
      pressedId={pressedId}
      logo={logo}
      decidedAt={decidedAt.current}
      failure={state === 'failed' ? localize('com_ui_approval_error') : undefined}
      compact={compact}
      notice={<SecondReadLine actionId={actionId} toolCallId={toolCallId} className="mt-3" />}
      details={
        request != null && preview != null ? (
          <ArgumentsPreview request={request} preview={preview} actionId={actionId} />
        ) : undefined
      }
      onPress={press}
    />
  );
}
