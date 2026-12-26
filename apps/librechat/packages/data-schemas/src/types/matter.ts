import type { Document, Types } from 'mongoose';

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Matters"). */
export type MatterState = 'open' | 'shown' | 'used' | 'put_off' | 'refused' | 'settled';

/** What a matter rests on: a conversation, a mail, a memory, by its id in the place it lives. */
export interface IMatterSource {
  kind: string;
  ref: string;
}

/** What was prepared for a matter: words, or a reference to something made. */
export interface IMatterPrepared {
  kind: string;
  ref?: string;
  text?: string;
}

/** One thing Vera noticed for one person, in one voice. Its text is personal data and is never logged. */
export interface IMatter {
  _id?: Types.ObjectId;
  /** The head user id of the person it belongs to. */
  user: string;
  /** The identity: a hash of the voice and the sources. The same matter found twice is one record. */
  key: string;
  /** The voice it belongs to (the model spec's name). Another voice's round never reads it. */
  voice: string;
  title: string;
  sources: IMatterSource[];
  /** A hash of what the sources said when last found: a different one is a material change. */
  fingerprint?: string;
  deadline?: Date;
  prepared?: IMatterPrepared[];
  state: MatterState;
  stateAt: Date;
  /** When a matter put off comes back. */
  returnAt?: Date;
  /** Its occasion ended: the next finding of the same sources is a new one. */
  over?: boolean;
  /** Retention: the record is removed after this. */
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export type IMatterDocument = IMatter & Document<Types.ObjectId>;

/** What a matter's state is judged from: no text of it. */
export type MatterStanding = Pick<IMatter, 'key' | 'state' | 'returnAt' | 'over' | 'fingerprint'>;

/** A write of one matter: the fields set, removed, and set only when it is new. */
export interface MatterWrite {
  set: Partial<IMatter>;
  unset?: Partial<Record<keyof IMatter, ''>>;
  insert?: Partial<IMatter>;
}
