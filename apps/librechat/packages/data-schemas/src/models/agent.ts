import { Model } from 'mongoose';
import type { IAgent } from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { applyOwnAgentDoor } from '~/tenant/ownAgentDoor';
import agentSchema from '~/schema/agent';

export function createAgentModel(mongoose: typeof import('mongoose')): Model<IAgent> {
  applyTenantIsolation(agentSchema);
  /* TENANT-ONLY: a person's own agent is its author's alone. */
  applyOwnAgentDoor(agentSchema);
  return mongoose.models.Agent || mongoose.model<IAgent>('Agent', agentSchema);
}
