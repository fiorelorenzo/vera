import { Schema } from 'mongoose';
import type { IPersonAgent } from '~/types';

const connectorSchema = new Schema(
  {
    server: { type: String, required: true },
    level: { type: String, enum: ['read', 'prepare', 'write'], required: true },
  },
  { _id: false },
);

const personAgentSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    state: { type: String, enum: ['live', 'draft'], required: true },
    draftOf: { type: Schema.Types.ObjectId },
    trial: { type: String },
    name: { type: String, default: '' },
    nameKey: { type: String },
    description: { type: String, default: '' },
    look: {
      character: String,
      color: String,
      accessory: String,
      glasses: Boolean,
    },
    answer: {
      length: String,
      tone: String,
      address: String,
    },
    instructions: { type: String, default: '' },
    model: { type: String, default: null },
    connectors: { type: [connectorSchema], default: [] },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

/** A person's agents, in the order they were made. */
personAgentSchema.index({ user: 1, state: 1, createdAt: 1 });
/** One draft a person. The owner's id is one tenant's, so neither unique index needs the tenant. */
personAgentSchema.index(
  { user: 1 },
  { unique: true, partialFilterExpression: { state: 'draft' }, name: 'user_one_draft' },
);
/** No two live agents of a person under one name, whatever two saves do at once. */
personAgentSchema.index(
  { user: 1, nameKey: 1 },
  { unique: true, partialFilterExpression: { state: 'live' }, name: 'user_live_name' },
);

export default personAgentSchema as unknown as Schema<IPersonAgent>;
