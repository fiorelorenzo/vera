import type { Document, Types } from 'mongoose';

/** One change of a team's project's instructions: who made it, when, and the text it replaced. */
export interface InstructionChange {
  /** The account id; empty once that person is erased. */
  by: string;
  at: Date;
  text: string;
}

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
  /** TENANT-ONLY: until when its first brief may be written with no proposal (`schema/chatProject.ts`). */
  firstBriefUntil?: Date;
  /** TENANT-ONLY: older memory tags that belong to the project. */
  memoryTags?: string[];
  /** TENANT-ONLY: the tracker projects whose open work the project shows. */
  /** TENANT-ONLY: set on a read of a project shared with the reader, never stored. */
  access?: 'editor' | 'viewer';
  /** TENANT-ONLY: shared with the person asking and not opened since. */
  unseen?: boolean;
  /** TENANT-ONLY: the team of the person asking that it was given to first. */
  team?: string;
  /** TENANT-ONLY: given to a team: its editors may change the instructions, and each change is kept. */
  instructionsTeam?: boolean;
  /** TENANT-ONLY: the linked GitHub repositories, written by the Settings service alone (`schema/chatProject.ts`). */
  repositories?: Array<{
    id: string;
    host: 'github';
    repositoryId: number;
    fullName: string;
    private?: boolean;
    branch: string;
    folder?: string;
    linkedBy: string;
    linkedByGithubId?: number;
    linkedByLogin?: string;
    linkedAt: Date;
    checkedAt?: Date;
    state: 'ok' | 'paused';
    reason?: 'lost-access' | 'gone' | 'archived' | 'not-installed';
  }>;
  trackerLinks?: Array<{
    server: string;
    kind: 'linear' | 'jira' | 'github';
    id: string;
    name: string;
    url?: string;
    site?: string;
  }>;
  conversationCount: number;
  lastConversationAt?: Date | null;
  lastConversationId?: string | null;
  /** TENANT-ONLY: the `<provider id>/<model id>` the project's conversations default to. */
  modelOverride?: string;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export interface IChatProjectDocument extends Omit<IChatProject, '_id'>, Document {
  /** TENANT-ONLY: each member's last opening of a project shared with them; never selected. */
  seenBy?: Array<{ user: string; at?: Date }>;
  /** TENANT-ONLY: the last changes of the instructions; never selected. */
  instructionHistory?: InstructionChange[];
}
