/**
 * TENANT-ONLY. One thing that waits for the person, or that was done for them, as a row: what a list of them needs to draw it,
 * open it and act on it. Nothing here is about one source: whoever has such things maps them to this.
 */
import type { LucideIcon } from 'lucide-react';

export type InitiativeKind = 'question' | 'filed' | 'matter' | 'checked';

/** `blocking`: something is stopped until the person answers. `done`: nothing is asked, and the row is a quiet line. */
export type InitiativeState = 'blocking' | 'waiting' | 'done';

export interface RowFact {
  label: string;
  /** Several values are listed one under the other. */
  value: string | string[];
}

export interface RowLink {
  label: string;
  url: string;
}

export interface RowActionInput {
  /** The words typed for this action, only when it takes some. */
  text?: string;
  /** The fields of the draft the person changed. */
  draft: Record<string, string>;
}

export interface RowAction {
  id: string;
  label: string;
  /** What the row says once it is done, where "Answered: <label>" does not fit. */
  said?: string;
  /** What follows from it, said under the button. */
  consequence?: string;
  /** Words that go with this action and with no other. */
  text?: { label: string; required: boolean; maxLength: number };
  /** An address the press goes to instead of running anything. */
  to?: string;
  /** Rejects with an `Error` whose message is what the person reads. */
  run: (input: RowActionInput) => Promise<void>;
}

/** A field the person may change before acting, as it starts. */
export interface RowDraftField {
  name: string;
  label: string;
  value: string;
  maxLength?: number;
}

/** One of the things a row lists, with its own link and its own way out. */
export interface RowItem {
  id: string;
  title: string;
  note: string;
  link?: RowLink;
  action?: { label: string; run: () => void };
}

export interface InitiativeRow {
  id: string;
  kind: InitiativeKind;
  /** Who brings it, as the person reads it. */
  voice?: string;
  icon: LucideIcon;
  title: string;
  /** One short thing about it, beside the voice on the closed line. */
  note?: string;
  state: InitiativeState;
  summary?: string;
  facts: RowFact[];
  links: RowLink[];
  items?: RowItem[];
  /** A setting that belongs with the row, under its items. */
  toggle?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
  draft?: RowDraftField[];
  actions: RowAction[];
  /** It opens in place, or at the address where it is answered. */
  opens: 'here' | { to: string };
  /** It ended without the person doing it here: what is said of it instead of its actions. */
  closed?: string;
}
