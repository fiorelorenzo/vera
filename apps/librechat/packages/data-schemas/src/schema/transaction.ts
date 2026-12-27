import mongoose, { Schema, Document, Types } from 'mongoose';

// @ts-ignore
export interface ITransaction extends Document {
  /** TENANT-ONLY: absent on a host service's row whose person is not known, which is the installation's. */
  user?: Types.ObjectId;
  conversationId?: string;
  tokenType: 'prompt' | 'completion' | 'credits';
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
  messageId?: string;
  /** Ledger tags: what the row was for. Null when the row has no such thing or it is unknown. */
  agentId?: string | null;
  projectId?: string | null;
  providerId?: string | null;
  providerKind?: string | null;
  runId?: string | null;
  /** TENANT-ONLY: the plan account that paid, on a host service's row. */
  accountId?: string | null;
  /** TENANT-ONLY: the person's own API key paid, so the row is not the installation's spend. */
  ownKey?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

const transactionSchema: Schema<ITransaction> = new Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    conversationId: {
      type: String,
      ref: 'Conversation',
      index: true,
    },
    tokenType: {
      type: String,
      enum: ['prompt', 'completion', 'credits'],
      required: true,
    },
    model: {
      type: String,
      index: true,
    },
    context: {
      type: String,
    },
    valueKey: {
      type: String,
    },
    rate: Number,
    rawAmount: Number,
    tokenValue: Number,
    inputTokens: { type: Number },
    writeTokens: { type: Number },
    readTokens: { type: Number },
    messageId: { type: String },
    agentId: { type: String, default: null },
    projectId: { type: String, default: null },
    providerId: { type: String, default: null },
    providerKind: { type: String, default: null },
    runId: { type: String, default: null },
    accountId: { type: String, default: null },
    ownKey: { type: Boolean },
    tenantId: {
      type: String,
      index: true,
    },
  },
  {
    timestamps: true,
  },
);

/** Usage reads: a period, then one person or everyone. */
transactionSchema.index({ tenantId: 1, createdAt: -1, user: 1 });
transactionSchema.index({ tenantId: 1, user: 1, createdAt: -1 });
/** Grouping by voice and by project over a period. */
transactionSchema.index({ tenantId: 1, agentId: 1, createdAt: -1 });
transactionSchema.index({ tenantId: 1, projectId: 1, createdAt: -1 });
/**
 * A coding-agent run enters the ledger once: a second ingestion of the same run is a duplicate key,
 * which the writer treats as "already there". Chat rows carry no `runId` and never reach this index.
 */
transactionSchema.index(
  { runId: 1, tokenType: 1, context: 1, tenantId: 1 },
  { unique: true, partialFilterExpression: { runId: { $type: 'string' } } },
);

export default transactionSchema;
