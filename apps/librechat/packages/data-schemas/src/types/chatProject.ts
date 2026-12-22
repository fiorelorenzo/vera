import type { Document, Types } from 'mongoose';

export interface IChatProject {
  _id?: Types.ObjectId;
  name: string;
  description?: string;
  instructions?: string;
  contextRevision?: number;
  file_ids?: string[];
  hasInstructions?: boolean;
  fileCount?: number;
  user: string;
  /** TENANT-ONLY: the project this one sits under. */
  parentProjectId?: string;
  /** TENANT-ONLY: the voice the project is bound to. */
  voice?: string;
  /** TENANT-ONLY: older memory tags that belong to the project. */
  memoryTags?: string[];
  conversationCount: number;
  lastConversationAt?: Date | null;
  lastConversationId?: string | null;
  /** TENANT-ONLY: the `<provider id>/<model id>` the project's conversations default to. */
  modelOverride?: string;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export interface IChatProjectDocument extends Omit<IChatProject, '_id'>, Document {}
