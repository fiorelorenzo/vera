import { Model } from 'mongoose';
import type * as t from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import personAgentSchema from '~/schema/personAgent';

export function createPersonAgentModel(mongoose: typeof import('mongoose')): Model<t.IPersonAgent> {
  applyTenantIsolation(personAgentSchema);
  return (
    mongoose.models.PersonAgent || mongoose.model<t.IPersonAgent>('PersonAgent', personAgentSchema)
  );
}
