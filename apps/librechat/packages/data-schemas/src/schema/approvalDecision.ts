import { Schema } from 'mongoose';
import type { IApprovalDecision } from '~/types/approvalDecision';
import { APPROVAL_DECISIONS, APPROVAL_OUTCOMES, APPROVAL_WITHHELD } from '~/types/approvalDecision';

const approvalDecisionSchema: Schema<IApprovalDecision> = new Schema<IApprovalDecision>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  conversationId: { type: String, required: true, immutable: true },
  actionId: { type: String, required: true, immutable: true },
  toolCallId: { type: String, required: true, immutable: true },
  name: { type: String, required: true, immutable: true },
  tool: { type: String, required: true, immutable: true },
  server: { type: String, immutable: true },
  agentId: { type: String, immutable: true },
  messageId: { type: String, immutable: true },
  decision: { type: String, enum: [...APPROVAL_DECISIONS], required: true, immutable: true },
  reason: { type: String, maxlength: 500, immutable: true },
  summary: {
    type: new Schema(
      {
        recipients: {
          type: new Schema(
            { count: { type: Number, required: true }, domains: { type: [String], default: [] } },
            { _id: false },
          ),
        },
        amount: { type: String, maxlength: 40 },
        host: { type: String, maxlength: 253 },
        file: {
          type: new Schema(
            { name: { type: String, required: true, maxlength: 120 }, sizeBytes: { type: Number } },
            { _id: false },
          ),
        },
      },
      { _id: false },
    ),
    immutable: true,
  },
  asked: {
    type: new Schema(
      {
        ask: { type: String, required: true, maxlength: 250 },
        done: { type: String, required: true, maxlength: 250 },
      },
      { _id: false },
    ),
    immutable: true,
  },
  message: {
    type: new Schema(
      {
        channel: { type: String, maxlength: 64 },
        count: { type: Number, required: true },
        to: { type: String, maxlength: 80 },
        self: { type: Boolean },
      },
      { _id: false },
    ),
    immutable: true,
  },
  question: {
    type: new Schema(
      {
        title: { type: String, required: true, maxlength: 500 },
        card: { type: String, maxlength: 200 },
        answer: { type: String, maxlength: 200 },
      },
      { _id: false },
    ),
    immutable: true,
  },
  decidedAt: { type: Date, required: true, immutable: true },
  /** Set once, after the approved call ran: a row that has one is never settled again. */
  outcome: { type: String, enum: [...APPROVAL_OUTCOMES] },
  outcomeAt: { type: Date },
  withheld: { type: String, enum: [...APPROVAL_WITHHELD] },
  tenantId: { type: String, index: true },
});

/** A decision is recorded once per pending action and tool call, however often the resume retries. */
approvalDecisionSchema.index(
  { conversationId: 1, actionId: 1, toolCallId: 1, tenantId: 1 },
  { unique: true },
);
/** The ledger listing: newest first. */
approvalDecisionSchema.index({ decidedAt: -1 });
approvalDecisionSchema.index({ user: 1, decidedAt: -1 });

export default approvalDecisionSchema;
