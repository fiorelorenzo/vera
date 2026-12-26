/**
 * The action card's pure rules (docs/develop/write-approval-gate.md, "Cards a model composes"): which pending call a composed card
 * belongs to, what each button's effect means on the wire, and how the card's state reads from the approval status.
 */
import type { Agents } from 'librechat-data-provider';
import type { CardState } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';

/** What the approval batch reports for an action (`getStatus` of the approval context). */
export type SubmitStatus = 'idle' | 'submitting' | 'submitted' | 'expired' | 'error';

/** `waiting` is the only state that asks for anything; `working` is a button pressed and the answer in flight. Every ask has these six. */
export type ActionCardState = CardState;

/** The chip's words for each state, the same on every card. */
export const CARD_STATE_KEY: Record<CardState, TranslationKeys> = {
  waiting: 'com_ui_action_card_state_waiting',
  working: 'com_ui_action_card_state_working',
  done: 'com_ui_action_card_state_done',
  declined: 'com_ui_action_card_state_declined',
  expired: 'com_ui_action_card_state_expired',
  failed: 'com_ui_action_card_state_failed',
};

/** Every effect a button of an approval card can carry. */
export type ActionCardEffect = Agents.ApprovalCardEffect;

export interface ActionCardButton {
  id: string;
  effect: ActionCardEffect;
  label: string;
}

/** What the card draws: an approval card the composer wrote. */
export interface ActionCardView {
  id: string;
  status: 'composing' | 'composed';
  title: string;
  note: string;
  facts: Agents.ApprovalCardFact[];
  buttons: ActionCardButton[];
  /** The model that wrote it; empty draws no footer. */
  model: string;
}

/** The card the composer wrote for tool call `toolCallId` of the pending action, if it wrote one for exactly that call. */
export function cardForToolCall(
  pendingAction: Agents.PendingAction | null | undefined,
  toolCallId: string,
): Agents.ApprovalCard | undefined {
  const card = pendingAction?.card;
  return card != null && card.toolCallId === toolCallId ? card : undefined;
}

/**
 * The decision a button's effect maps to, as the head will resume the call with it. The server derives the same decision from its
 * stored record and replaces whatever is posted (rule 3), so this exists for the approval batch's own bookkeeping and an honest
 * repeat of the same click.
 */
export function decisionForButton(
  button: Agents.ApprovalCardButton,
  toolCallId: string,
): Agents.ToolApprovalResolution {
  if (button.effect === 'approve') {
    return { tool_call_id: toolCallId, decision: 'approve' };
  }
  return {
    tool_call_id: toolCallId,
    decision: 'reject',
    ...(button.effect === 'reply' ? { reason: button.label } : {}),
  };
}

/** The card's state from the batch's submit status and the button that was pressed. */
export function cardState(
  status: SubmitStatus,
  pressed: Agents.ApprovalCardButton | undefined,
): ActionCardState {
  switch (status) {
    case 'submitting':
      return 'working';
    case 'submitted':
      return pressed?.effect === 'approve' ? 'done' : 'declined';
    case 'expired':
      return 'expired';
    case 'error':
      return 'failed';
    default:
      return 'waiting';
  }
}

/** The element a pointer scrolls to: the card of this action wherever it is drawn. */
export const cardSelector = (cardId: string): string => `[data-action-card-id="${cardId}"]`;
