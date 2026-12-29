import { Schema } from 'mongoose';
import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH_CEILING,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH_CEILING,
} from 'librechat-data-provider';
import type { IChatProjectDocument } from '~/types';

const chatProjectSchema: Schema<IChatProjectDocument> = new Schema<IChatProjectDocument>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
      index: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: MAX_CHAT_PROJECT_DESCRIPTION_LENGTH_CEILING,
    },
    instructions: {
      type: String,
      default: '',
      maxlength: MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH_CEILING,
    },
    contextRevision: {
      type: Number,
      default: 0,
      min: 0,
    },
    file_ids: {
      type: [String],
      default: [],
    },
    user: {
      type: String,
      required: true,
      index: true,
    },
    /** TENANT-ONLY: the project this one sits under (`methods/chatProjectParent.ts`). */
    parentProjectId: {
      type: String,
    },
    /** TENANT-ONLY: the voice the project is bound to: the one, beside the chat voice, that reaches its pages. */
    voice: {
      type: String,
    },
    /** TENANT-ONLY: older memory tags that belong to the project (`methods/chatProjectMemory.ts`). */
    memoryTags: {
      type: [String],
      default: undefined,
    },
    /** TENANT-ONLY: the tracker projects whose open work the project shows (`@librechat/api`, `projects/work.ts`). */
    trackerLinks: {
      type: [
        {
          _id: false,
          server: { type: String, required: true },
          kind: { type: String, required: true },
          id: { type: String, required: true },
          name: { type: String, required: true },
          url: { type: String },
          site: { type: String },
        },
      ],
      default: undefined,
    },
    /**
     * TENANT-ONLY: the GitHub repositories the project links, read by every member's chats in it. Written only by the Settings
     * service, which checks who may (docs/develop/servers/code-access.md): no update of the head carries it.
     */
    repositories: {
      type: [
        {
          _id: false,
          id: { type: String, required: true },
          host: { type: String, required: true },
          repositoryId: { type: Number, required: true },
          fullName: { type: String, required: true },
          private: { type: Boolean },
          branch: { type: String, required: true },
          folder: { type: String },
          linkedBy: { type: String, required: true },
          linkedByGithubId: { type: Number },
          linkedByLogin: { type: String },
          linkedAt: { type: Date, required: true },
          /** When GitHub last confirmed the link reads. */
          checkedAt: { type: Date },
          state: { type: String, required: true },
          reason: { type: String },
        },
      ],
      default: undefined,
    },
    /**
     * TENANT-ONLY: set where the person made the project on its pages' dialog: until then a voice may write its first brief with no
     * proposal (docs/develop/servers/projects.md, "The first brief").
     */
    firstBriefUntil: {
      type: Date,
    },
    /**
     * TENANT-ONLY: when each member it is shared with last opened it, for the dot on a new share. Never selected: it goes to
     * nobody's browser and into nobody's export.
     */
    seenBy: {
      type: [{ _id: false, user: { type: String, required: true }, at: { type: Date } }],
      default: undefined,
      select: false,
    },
    /**
     * TENANT-ONLY: the last changes of the instructions of a project given to a team, newest last: who, when and the text that
     * was there before. They reach every member's turn, so each change can be undone. Never selected.
     */
    instructionHistory: {
      type: [
        {
          _id: false,
          by: { type: String },
          at: { type: Date },
          text: { type: String, default: '' },
        },
      ],
      default: undefined,
      select: false,
    },
    conversationCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastConversationAt: {
      type: Date,
      default: null,
      index: true,
    },
    lastConversationId: {
      type: String,
      default: null,
    },
    /** TENANT-ONLY: the `<provider id>/<model id>` the project's conversations default to; unset follows the voice. */
    modelOverride: {
      type: String,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

chatProjectSchema.index({ user: 1, name: 1, _id: 1 });
chatProjectSchema.index({ user: 1, createdAt: -1, _id: -1 });
chatProjectSchema.index({ user: 1, lastConversationAt: -1, _id: -1 });

export default chatProjectSchema;
