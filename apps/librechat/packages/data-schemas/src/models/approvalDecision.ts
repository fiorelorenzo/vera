import type { Model } from 'mongoose';
import type { IApprovalDecision } from '~/types/approvalDecision';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import approvalDecisionSchema from '~/schema/approvalDecision';

/**
 * The ledger of chat approval decisions. No TTL index on purpose: unlike the checkpoints, a
 * decision must outlive the day it was made.
 */
export function createApprovalDecisionModel(
  mongoose: typeof import('mongoose'),
): Model<IApprovalDecision> {
  applyTenantIsolation(approvalDecisionSchema);
  return (
    mongoose.models.ApprovalDecision ||
    mongoose.model<IApprovalDecision>('ApprovalDecision', approvalDecisionSchema)
  );
}
