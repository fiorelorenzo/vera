import type { CardState } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';

/** The chip's words for each state, the same on every card. */
export const CARD_STATE_KEY: Record<CardState, TranslationKeys> = {
  waiting: 'com_ui_action_card_state_waiting',
  working: 'com_ui_action_card_state_working',
  done: 'com_ui_action_card_state_done',
  declined: 'com_ui_action_card_state_declined',
  expired: 'com_ui_action_card_state_expired',
  failed: 'com_ui_action_card_state_failed',
};
