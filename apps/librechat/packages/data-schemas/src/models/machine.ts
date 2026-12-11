import type { Model } from 'mongoose';
import type { IMachineDocument, IMachinePairingDocument } from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { machineSchema, machinePairingSchema } from '~/schema/machine';

export function createMachineModel(mongoose: typeof import('mongoose')): Model<IMachineDocument> {
  applyTenantIsolation(machineSchema);
  return mongoose.models.Machine || mongoose.model<IMachineDocument>('Machine', machineSchema);
}

export function createMachinePairingModel(
  mongoose: typeof import('mongoose'),
): Model<IMachinePairingDocument> {
  applyTenantIsolation(machinePairingSchema);
  return (
    mongoose.models.MachinePairing ||
    mongoose.model<IMachinePairingDocument>('MachinePairing', machinePairingSchema)
  );
}
