/**
 * The states every action card is in, whatever it asks (docs/develop/decisions.md, the action card rows): `waiting` is the
 * only one that asks for anything; `working` is an answer in flight; the other four say what became of it. One list, so a gate, a password
 * request, a question, a task's question, an artifact's questions and an approval all say the same thing in the same colour.
 */
import { CircleCheck, CircleX, Clock, TimerOff, TriangleAlert } from 'lucide-react';
import type { AskAnswerStatus } from '../../react/parts/ask';

export type CardState = 'waiting' | 'working' | 'done' | 'declined' | 'expired' | 'failed';

/** What the card's hairline and fill say, as the person reads it. `waiting` and `plain` are calm: a question's words ask, not a colour. */
export type CardTone = 'waiting' | 'done' | 'closed' | 'failed' | 'plain';

export const CARD_TONE: Record<CardState, CardTone> = {
  waiting: 'waiting',
  working: 'waiting',
  done: 'done',
  declined: 'closed',
  expired: 'closed',
  failed: 'failed',
};

export const CARD_STATE_ICON: Record<CardState, typeof Clock> = {
  waiting: Clock,
  working: Clock,
  done: CircleCheck,
  declined: CircleX,
  expired: TimerOff,
  failed: TriangleAlert,
};

export const CARD_CHIP_CLASS: Record<CardState, string> = {
  waiting: 'bg-surface-tertiary text-text-secondary',
  working: 'bg-surface-tertiary text-text-secondary',
  done: 'bg-status-success-subtle text-status-success',
  declined: 'bg-surface-tertiary text-text-secondary',
  expired: 'bg-surface-tertiary text-text-secondary',
  failed: 'bg-status-error-subtle text-status-error',
};

/** The keys of each state's word, the same on every card: the app's locales say them. */
export const CARD_STATE_LABEL_KEY: Record<CardState, string> = {
  waiting: 'com_ui_action_card_state_waiting',
  working: 'com_ui_action_card_state_working',
  done: 'com_ui_action_card_state_done',
  declined: 'com_ui_action_card_state_declined',
  expired: 'com_ui_action_card_state_expired',
  failed: 'com_ui_action_card_state_failed',
};

/** What the model's own question is doing, as the card says it. */
export function cardStateOfAsk(status: AskAnswerStatus): CardState {
  switch (status) {
    case 'submitting':
      return 'working';
    case 'submitted':
      return 'done';
    case 'expired':
      return 'expired';
    case 'error':
      return 'failed';
    default:
      return 'waiting';
  }
}
