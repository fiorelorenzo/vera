/**
 * TENANT-ONLY. A composed approval card wired to the head's approval machinery: it declares its call to the batch the way
 * the review panel's card does, records the decision a pressed button maps to, and submits with the pressed button's name so the
 * server reads the decision from its own stored record (docs/develop/write-approval-gate.md, rule 3). The facts band is the card's own; the
 * call's arguments, drawn by the review panel's preview, sit behind "Show the arguments". A message is the exception: its draft is
 * what the card shows, open and editable where the gate allows it, and an edited one is sent as the edit it is, not as the button.
 */
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { buildApprovalPreview, parseArguments, resolveEffectiveArguments } from '@librechat/chat';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { ArgumentsPreview, readsAsMessage } from '~/components/Chat/approval/ArgumentsPreview';
import { approvalWording, fileApprovalWording } from '~/components/Chat/approval/wording';
import SecondReadLine from '~/components/Chat/approval/SecondReadLine';
import ToolIcon, { getToolIconType } from '~/components/Chat/Messages/Content/ToolOutput/ToolIcon';
import {
  useApprovalContext,
  useResumeSubmit,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import { resolveConnector, useMCPConnectors } from '~/hooks/MCP';
import { useMCPServersQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import ActionCard from './ActionCard';
import { useDrawnCardClaim } from './drawnCards';
import { cardState, decisionForButton } from './model';
import type { SubmitStatus } from './model';

/** How many words in a row make a quotation of a text; a shorter text is quoted whole. */
const QUOTED_WORDS = 4;

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether the note repeats words of a text the person has since changed, and so says what will no longer be sent. */
function quotesChangedText(
  note: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const said = ` ${wordsOf(note).join(' ')} `;
  return Object.entries(before).some(([key, value]) => {
    if (typeof value !== 'string' || key === 'intent' || value === after[key]) {
      return false;
    }
    const words = wordsOf(value);
    const span = Math.min(QUOTED_WORDS, words.length);
    return words.some(
      (_, at) =>
        at + span <= words.length && said.includes(` ${words.slice(at, at + span).join(' ')} `),
    );
  });
}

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
  const { data: mcpServers } = useMCPServersQuery();
  const {
    setDecision,
    getDecisionDraft,
    getStatus,
    registerToolCall,
    unregisterToolCall,
    isReady,
  } = useApprovalContext();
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
  const isMessage = useMemo(
    () => request != null && preview != null && readsAsMessage(request, preview),
    [request, preview],
  );
  const editable =
    pendingAction?.payload.type === 'tool_approval' &&
    pendingAction.payload.review_configs
      .find((entry) => entry.tool_call_id === toolCallId)
      ?.allowed_decisions.includes('edit') === true;
  const toolName = request?.name ?? '';
  const serverId = serverIdOf(toolName);
  const logo = (
    <ToolIcon
      type={getToolIconType(toolName)}
      connector={serverId != null ? resolveConnector(connectors, serverId) : undefined}
    />
  );

  const fileText =
    request != null ? fileApprovalWording(request.name, request.arguments, localize) : null;
  const wording =
    (request != null
      ? approvalWording(request.name, mcpServers, localize, request.description)
      : null) ?? (fileText != null ? { description: fileText } : undefined);

  const status = getStatus(actionId) as SubmitStatus;
  const pressed = card.buttons.find((button) => button.id === pressedId);
  const state = cardState(status, pressed);
  if (state === 'done' || state === 'declined') {
    decidedAt.current ??= new Date();
  }

  /** What the person's draft would send in place of the voice's words, or null while it says the same. */
  const draft = getDecisionDraft(actionId, toolCallId);
  const changed =
    draft != null && request != null ? resolveEffectiveArguments(request.arguments, draft) : null;
  const edited =
    changed?.edited === true && !changed.invalid
      ? (changed.arguments as Record<string, unknown>)
      : null;
  const stale =
    edited != null &&
    request != null &&
    quotesChangedText(card.note, parseArguments(request.arguments) ?? {}, edited);

  const press = (button: Agents.ApprovalCardButton) => {
    if (status === 'submitting' || status === 'submitted' || status === 'expired') {
      return;
    }
    setPressedId(button.id);
    /** A yes on a draft the person changed: the button's stored decision would send the voice's words, so the edit goes instead. */
    const editedArguments = button.effect === 'approve' ? edited : null;
    setDecision(
      actionId,
      toolCallId,
      editedArguments == null
        ? decisionForButton(button, toolCallId)
        : { tool_call_id: toolCallId, decision: 'edit', editedArguments },
    );
    if (isReady(actionId)) {
      submitToolApproval(
        actionId,
        editedArguments == null ? { id: card.id, buttonId: button.id } : undefined,
      );
    }
  };

  return (
    <ActionCard
      card={stale ? { ...card, note: '' } : card}
      state={state}
      pressedId={pressedId}
      logo={logo}
      decidedAt={decidedAt.current}
      failure={state === 'failed' ? localize('com_ui_approval_error') : undefined}
      compact={compact}
      wording={wording}
      notice={<SecondReadLine actionId={actionId} toolCallId={toolCallId} className="mt-3" />}
      draft={
        isMessage && request != null && preview != null ? (
          <ArgumentsPreview
            request={request}
            preview={preview}
            actionId={actionId}
            editable={editable}
          />
        ) : undefined
      }
      details={
        !isMessage && request != null && preview != null ? (
          <ArgumentsPreview request={request} preview={preview} actionId={actionId} />
        ) : undefined
      }
      onPress={press}
    />
  );
}
