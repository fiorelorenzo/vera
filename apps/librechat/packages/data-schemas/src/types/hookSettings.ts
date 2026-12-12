import type { Document, Types } from 'mongoose';

/** TENANT-ONLY (LOR-945, docs/head/machines.md, "Machines"). A person's hook settings: one per person, served to each of their machines. */
export interface IHookSettings {
  _id?: Types.ObjectId;
  /** The head user id of the person. */
  user: string;
  gmail: {
    /** Vera connector names of the Google accounts whose signature carries no name. */
    typedClosingServers: string[];
  };
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export interface IHookSettingsDocument extends Omit<IHookSettings, '_id'>, Document {}
