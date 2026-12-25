import type { Model } from 'mongoose';
import type { IInitiativeCheckDocument } from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { initiativeCheckSchema } from '~/schema/initiative';

export function createInitiativeCheckModel(
  mongoose: typeof import('mongoose'),
): Model<IInitiativeCheckDocument> {
  applyTenantIsolation(initiativeCheckSchema);
  return (
    mongoose.models.InitiativeCheck ||
    mongoose.model<IInitiativeCheckDocument>('InitiativeCheck', initiativeCheckSchema)
  );
}
