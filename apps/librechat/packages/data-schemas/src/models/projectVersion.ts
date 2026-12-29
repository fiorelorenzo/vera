/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What the instructions of a team's project said before each of its last changes, one record per change. Kept apart from the
 * project: a release without this sends a project's record to whoever opens it, and reads nothing here.
 */
import { Schema } from 'mongoose';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface IProjectVersion {
  _id: Types.ObjectId;
  tenantId?: string;
  projectId: Types.ObjectId;
  /** The project's owner, whose record this is. */
  user: string;
  /** Who made the change; empty once that person is erased. */
  by: string;
  at: Date;
  /** The text the change replaced. */
  text: string;
}

const projectVersionSchema: Schema<IProjectVersion> = new Schema<IProjectVersion>({
  tenantId: { type: String },
  projectId: { type: Schema.Types.ObjectId, required: true },
  user: { type: String, required: true },
  by: { type: String, default: '' },
  at: { type: Date, required: true },
  text: { type: String, default: '' },
});
projectVersionSchema.index({ tenantId: 1, projectId: 1, at: -1 });
projectVersionSchema.index({ tenantId: 1, user: 1 });
projectVersionSchema.index({ tenantId: 1, by: 1 });

export function createProjectVersionModel(
  mongoose: typeof import('mongoose'),
): Model<IProjectVersion> {
  applyTenantIsolation(projectVersionSchema);
  return (
    (mongoose.models.VeraProjectVersion as Model<IProjectVersion>) ??
    mongoose.model('VeraProjectVersion', projectVersionSchema)
  );
}
