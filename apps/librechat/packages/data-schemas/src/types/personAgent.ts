import type { Document, Types } from 'mongoose';

/** `draft` is the sheet being filled in, at most one a person; only a `live` agent is listed. */
export type PersonAgentState = 'live' | 'draft';

export type PersonAgentLevel = 'read' | 'prepare' | 'write';

export interface PersonAgentConnector {
  server: string;
  /** The catalog or hosted kind of the server, where the head knows it. */
  kind?: string;
  level: PersonAgentLevel;
}

export interface PersonAgentLook {
  character?: string;
  color?: string;
  accessory?: string;
  glasses?: boolean;
}

export interface PersonAgentAnswer {
  length?: string;
  tone?: string;
  address?: string;
}

/** What a person chose for an agent of their own. */
export interface PersonAgentFields {
  name: string;
  description: string;
  look: PersonAgentLook;
  answer: PersonAgentAnswer;
  instructions: string;
  /** `<provider>/<model>[#account]`, or null for the first agent's. */
  model: string | null;
  connectors: PersonAgentConnector[];
}

export interface IPersonAgent extends Omit<Document, 'model'>, PersonAgentFields {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  state: PersonAgentState;
  /** The live agent a draft edits; absent for a new one. */
  draftOf?: Types.ObjectId;
  /** The name as two of a person's agents are compared, set on a live agent. */
  nameKey?: string;
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** A stored agent as a plain record: `id` and `draftOf` are strings. */
export interface PersonAgentRecord extends PersonAgentFields {
  id: string;
  state: PersonAgentState;
  draftOf?: string;
  createdAt: Date;
  updatedAt: Date;
}
