/**
 * TENANT-ONLY. What a message card holds that the thread does not, per conversation and by call id: the person's changes, the
 * decisions on their way, and the calls a pause asked about (a delegated voice's live call is on no part yet). Kept outside the
 * card, so a card that remounts, or a message that comes back in a new pause, keeps what was written.
 */
import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { Draft, SendCall } from './model';

export interface Asked extends SendCall {
  /** The reply the pause belongs to, when it says. */
  messageId?: string;
}

export interface SendMemory {
  drafts: Record<string, Draft>;
  /** By call id, the pause last answered for it. */
  posted: Record<string, string>;
  asked: Record<string, Asked>;
  /** By call id: the head said its question was already closed. */
  closed: Record<string, true>;
}

export const sendMemoryFamily = atomFamily((_conversationId: string) =>
  atom<SendMemory>({ drafts: {}, posted: {}, asked: {}, closed: {} }),
);
