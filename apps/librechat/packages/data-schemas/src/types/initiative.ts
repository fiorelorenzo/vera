import type { Document, Types } from 'mongoose';

/** TENANT-ONLY (docs/head/new-chat.md, "Initiative"). What one voice's source held when last looked at: hashes, never a word of it. */
export interface IInitiativeCursor {
  key: string;
  seen: string[];
}

/** A round that was asked for: its voice and why, and how many new items each kind of source had. */
export interface IInitiativeRound {
  voice: string;
  reason: 'new' | 'day';
  news: Array<{ kind: string; count: number }>;
  at: Date;
}

/** A round that is due and not asked yet. */
export type IInitiativePending = Pick<IInitiativeRound, 'voice' | 'reason' | 'news'> & {
  /** It already ended on a limit once. */
  retried?: boolean;
};

/** What the last pass made of every voice's open matters, by their keys. */
export interface IInitiativeBrief {
  at: Date;
  order: string[];
  groups: Array<{ keys: string[]; note: string }>;
  line: { text: string; keys: string[] } | null;
}

/** Where Vera's check stands for one person. */
export interface IInitiativeCheck {
  _id?: Types.ObjectId;
  user: string;
  /** When the last check was claimed: the next one waits for the installation's frequency. */
  checkedAt?: Date;
  /** The person's local day whose start already had its rounds. */
  day?: string;
  cursors: IInitiativeCursor[];
  rounds: IInitiativeRound[];
  pending?: IInitiativePending[];
  /** For the person's eyes only: no round is given it. */
  brief?: IInitiativeBrief;
  tenantId?: string;
}

export type IInitiativeCheckDocument = IInitiativeCheck & Document<Types.ObjectId>;
