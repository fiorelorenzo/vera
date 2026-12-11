import type { Model } from 'mongoose';
import type { IHookSettingsDocument } from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { hookSettingsSchema } from '~/schema/hookSettings';

export function createHookSettingsModel(
  mongoose: typeof import('mongoose'),
): Model<IHookSettingsDocument> {
  applyTenantIsolation(hookSettingsSchema);
  return (
    mongoose.models.HookSettings ||
    mongoose.model<IHookSettingsDocument>('HookSettings', hookSettingsSchema)
  );
}
