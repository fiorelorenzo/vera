import type { Model } from 'mongoose';
import type { IMatterDocument } from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { matterSchema } from '~/schema/matter';

export function createMatterModel(mongoose: typeof import('mongoose')): Model<IMatterDocument> {
  applyTenantIsolation(matterSchema);
  return mongoose.models.Matter || mongoose.model<IMatterDocument>('Matter', matterSchema);
}
