import { CircleCheck, CircleHelp, CircleStop, CircleX, Clock, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { StatusTone } from '@librechat/client';

/**
 * The icon of each state the head says out loud (`docs/develop/decisions.md`, 2026-12-01, the status icon row): Approvato a circled check, Rifiutato
 * a circled x, In attesa a clock, Non riuscito a warning triangle, Fermato a circle with a square. A state that needs a person (a sign-in missing, a key
 * missing) is the warning triangle in its warning colour; one that was never looked at is a circled question mark. The colour is the tone's, chosen at the
 * call site; the words are always written beside the icon, so no state is told by colour alone. Every list that shows a state uses `StatusBadge` with these.
 */
export const STATUS_ICON = {
  done: CircleCheck,
  rejected: CircleX,
  waiting: Clock,
  failed: TriangleAlert,
  stopped: CircleStop,
  attention: TriangleAlert,
  unknown: CircleHelp,
} as const satisfies Record<string, LucideIcon>;

export type StatusKind = keyof typeof STATUS_ICON;

export type Look = { tone: StatusTone; icon: LucideIcon };

/** A state's tone and icon in one place, so two lists that show the same state draw the same badge. */
export const LOOK: Record<StatusKind, Look> = {
  done: { tone: 'success', icon: STATUS_ICON.done },
  rejected: { tone: 'error', icon: STATUS_ICON.rejected },
  waiting: { tone: 'neutral', icon: STATUS_ICON.waiting },
  failed: { tone: 'error', icon: STATUS_ICON.failed },
  stopped: { tone: 'neutral', icon: STATUS_ICON.stopped },
  attention: { tone: 'warning', icon: STATUS_ICON.attention },
  unknown: { tone: 'neutral', icon: STATUS_ICON.unknown },
};
