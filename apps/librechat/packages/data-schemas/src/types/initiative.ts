import type { Document, Types } from 'mongoose';

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Initiative"). What one voice's source held when last looked at: hashes, never a word of it. */
export interface IInitiativeCursor {
  key: string;
  seen: string[];
}

/** How a round ended and what it asked of the model. */
export interface IInitiativeResult {
  ended?: string;
  /** The limit that brought it to its last call, where it still handed over. */
  limit?: string;
  calls?: number;
  promptTokens?: number;
  /** Of the round's own new items, how many it never looked at. */
  unseen?: number;
  /** Of the prompt tokens, those the provider read from its cache. */
  cacheReadTokens?: number;
  completionTokens?: number;
}

/** A round that was asked for: its voice and why, and how many new items each kind of source had. */
export interface IInitiativeRound extends IInitiativeResult {
  voice: string;
  reason: 'new' | 'day';
  news: Array<{ kind: string; count: number }>;
  at: Date;
}

/** A round that is due and not asked yet. */
/** A new item by the id its connector's tools take: a mail, an event, a tracker item. */
export interface IInitiativeItem {
  kind: string;
  id: string;
  /** The card it is about, where the id is a notification's. */
  key?: string;
  /** The source it came from (`<kind>|<account or server>`), absent for the person's own chats. */
  from?: string;
  /** It was already given back once. */
  again?: boolean;
  /** Counted and not named to the round: no other voice reads where it came from. */
  quiet?: boolean;
}

export type IInitiativePending = Pick<IInitiativeRound, 'voice' | 'reason' | 'news'> & {
  /** The new items that are this round's own. */
  items?: IInitiativeItem[];
  /** The items of its shared inboxes that were given to other voices. */
  others?: IInitiativeItem[];
  /** It already failed once. */
  retried?: boolean;
  /** The daily visits whose page changed, by their key. */
  pages?: string[];
};

/** What one daily visit keeps of a profile and service: when it was made and hashes of the page's lines. */
export interface IInitiativeVisit {
  key: string;
  server: string;
  voice: string;
  name: string;
  /** The person's local day it was last made. */
  day?: string | null;
  at?: Date;
  outcome?: string;
  stamp?: string;
  /** The page asked to sign in, or the sign-in was lost: nothing is visited until it is back. */
  out?: boolean;
  gone?: boolean;
  matter?: string | null;
  lines?: string[];
  /** The page was longer than what is read of it. */
  truncated?: boolean;
  /** When a visit was last started, whatever came of it. */
  tried?: Date;
  /** The day a round was last started for its news, and whether news waits for the next. */
  told?: string;
  untold?: boolean;
}

/** What the last pass made of every voice's open matters, by their keys. */
export interface IInitiativeBrief {
  at: Date;
  order: string[];
  groups: Array<{ keys: string[]; note: string }>;
  line: { text: string; keys: string[] } | null;
  /** What it marked as unable to wait; `private` words stay off a locked screen; `held`: marked by an earlier pass, not this one. */
  urgent?: Array<{ key: string; private: boolean; held?: boolean; at?: Date; day?: string }>;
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
  visits?: IInitiativeVisit[];
  /** For the person's eyes only: no round is given it. */
  brief?: IInitiativeBrief;
  /** When the person last read the new chat's list. */
  listedAt?: Date;
  /** The matters pushed to the person's devices, by the deadline they had; `seen` ones were on the screen and not sent. */
  pushed?: Array<{ key: string; deadline: Date; at: Date; seen?: boolean }>;
  tenantId?: string;
}

export type IInitiativeCheckDocument = IInitiativeCheck & Document<Types.ObjectId>;
