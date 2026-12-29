/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A team and who is in it. The installation's own team (`kind: 'home'`) is one record and no more: its name, its roles and who
 * is in it come from the tenant file and the accounts, so it has no memberships, and an installation that goes back a release
 * loses nothing. A made team keeps all of that here.
 */
import { Schema } from 'mongoose';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export type TeamKind = 'home' | 'made';

export interface TeamRole {
  key: string;
  name: string;
  can: string[];
}

export interface ITeam {
  _id: Types.ObjectId;
  tenantId?: string;
  kind: TeamKind;
  name?: string;
  roles?: TeamRole[];
  /** The account that made it, or what stands for it once erased. */
  createdBy?: string;
  createdAt?: Date;
  closedAt?: Date;
}

export interface ITeamMembership {
  _id: Types.ObjectId;
  tenantId?: string;
  teamId: Types.ObjectId;
  userId: Types.ObjectId;
  /** Keys of the team's roles, `owner` and the other built-in ones included. */
  roles: string[];
  invitedBy?: string;
  joinedAt: Date;
}

const teamSchema: Schema<ITeam> = new Schema<ITeam>(
  {
    tenantId: { type: String },
    kind: { type: String, enum: ['home', 'made'], required: true },
    name: { type: String },
    roles: {
      type: [{ _id: false, key: String, name: String, can: [String] }],
      default: undefined,
    },
    createdBy: { type: String },
    closedAt: { type: Date },
  },
  { timestamps: true },
);
teamSchema.index(
  { tenantId: 1, kind: 1 },
  { unique: true, partialFilterExpression: { kind: 'home' } },
);

const membershipSchema: Schema<ITeamMembership> = new Schema<ITeamMembership>({
  tenantId: { type: String },
  teamId: { type: Schema.Types.ObjectId, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  roles: { type: [String], required: true },
  invitedBy: { type: String },
  joinedAt: { type: Date, default: Date.now },
});
membershipSchema.index({ tenantId: 1, teamId: 1, userId: 1 }, { unique: true });
membershipSchema.index({ userId: 1, tenantId: 1 });

/** What an administrator of the installation can give a team. */
export const TEAM_GIVE_KINDS = ['connector'] as const;
export type TeamGiveKind = (typeof TEAM_GIVE_KINDS)[number];

/** One thing a team was given: a connector of the installation, by its name. */
export interface ITeamGive {
  _id: Types.ObjectId;
  tenantId?: string;
  teamId: Types.ObjectId;
  kind: TeamGiveKind;
  ref: string;
  /** The account that gave it, or what stands for it once erased. */
  givenBy: string;
  givenAt: Date;
}

const giveSchema: Schema<ITeamGive> = new Schema<ITeamGive>({
  tenantId: { type: String },
  teamId: { type: Schema.Types.ObjectId, required: true },
  kind: { type: String, enum: TEAM_GIVE_KINDS, required: true },
  ref: { type: String, required: true },
  givenBy: { type: String, required: true },
  givenAt: { type: Date, default: Date.now },
});
giveSchema.index({ tenantId: 1, teamId: 1, kind: 1, ref: 1 }, { unique: true });

export function createTeamGiveModel(mongoose: typeof import('mongoose')): Model<ITeamGive> {
  applyTenantIsolation(giveSchema);
  return (
    (mongoose.models.VeraTeamGive as Model<ITeamGive>) ?? mongoose.model('VeraTeamGive', giveSchema)
  );
}

export function createTeamModel(mongoose: typeof import('mongoose')): Model<ITeam> {
  applyTenantIsolation(teamSchema);
  return (mongoose.models.VeraTeam as Model<ITeam>) ?? mongoose.model('VeraTeam', teamSchema);
}

export function createTeamMembershipModel(
  mongoose: typeof import('mongoose'),
): Model<ITeamMembership> {
  applyTenantIsolation(membershipSchema);
  return (
    (mongoose.models.VeraMembership as Model<ITeamMembership>) ??
    mongoose.model('VeraMembership', membershipSchema)
  );
}
