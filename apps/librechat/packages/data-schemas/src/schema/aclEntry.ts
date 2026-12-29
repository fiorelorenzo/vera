import { Schema } from 'mongoose';
import { PrincipalType, PrincipalModel, ResourceType } from 'librechat-data-provider';
import type { IAclEntry } from '~/types';
import { MAX_PERM_BITS } from '~/common/permissions';
import { guardTeamGrants } from '~/tenant/teamsHeld';

const aclEntrySchema: Schema<IAclEntry> = new Schema<IAclEntry>(
  {
    principalType: {
      type: String,
      enum: Object.values(PrincipalType),
      required: true,
    },
    principalId: {
      type: Schema.Types.Mixed, // Can be ObjectId for users/groups or String for roles
      refPath: 'principalModel',
      required: function (this: IAclEntry) {
        return this.principalType !== PrincipalType.PUBLIC;
      },
      index: true,
    },
    principalModel: {
      type: String,
      enum: Object.values(PrincipalModel),
      required: function (this: IAclEntry) {
        return this.principalType !== PrincipalType.PUBLIC;
      },
    },
    resourceType: {
      type: String,
      enum: Object.values(ResourceType),
      required: true,
    },
    resourceId: {
      type: Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    permBits: {
      type: Number,
      default: 1,
      min: 0,
      max: MAX_PERM_BITS,
      validate: {
        validator: Number.isInteger,
        message: '`permBits` must be an integer',
      },
    },
    roleId: {
      type: Schema.Types.ObjectId,
      ref: 'AccessRole',
    },
    inheritedFrom: {
      type: Schema.Types.ObjectId,
      sparse: true,
      index: true,
    },
    grantedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    grantedAt: {
      type: Date,
      default: Date.now,
    },
    expiredAt: {
      type: Date,
    },
    /**
     * TENANT-ONLY: set on every grant made since a new share of a project shows a dot (`tenant/newsSince.ts`): a grant from before
     * carries nothing, so no share that was already there lights up at the update. A change of level keeps the grant and its date.
     */
    announce: {
      type: Boolean,
      default: true,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

aclEntrySchema.index({
  principalId: 1,
  principalType: 1,
  resourceType: 1,
  resourceId: 1,
  tenantId: 1,
});
aclEntrySchema.index({ resourceId: 1, principalType: 1, principalId: 1, tenantId: 1 });
aclEntrySchema.index({ principalId: 1, permBits: 1, resourceType: 1, tenantId: 1 });
/** Covers `findPublicResourceIds` and the public branch of `findAccessibleResources`. */
aclEntrySchema.index({ principalType: 1, resourceType: 1, permBits: 1, resourceId: 1 });
aclEntrySchema.index({ expiredAt: 1 }, { expireAfterSeconds: 0 });
/* TENANT-ONLY: where a team may be granted anything (`tenant/teamsHeld.ts`). */
guardTeamGrants(aclEntrySchema);

export default aclEntrySchema;
