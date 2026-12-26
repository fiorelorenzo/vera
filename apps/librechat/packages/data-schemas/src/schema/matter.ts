import { Schema } from 'mongoose';
import type { IMatterDocument } from '~/types';

const matterStates = ['open', 'shown', 'used', 'put_off', 'refused', 'settled'];

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Matters"). */
export const matterSchema: Schema<IMatterDocument> = new Schema<IMatterDocument>(
  {
    user: { type: String, required: true, immutable: true },
    key: { type: String, required: true, immutable: true },
    voice: { type: String, required: true, immutable: true },
    title: { type: String, required: true },
    sources: {
      type: [
        new Schema(
          { kind: { type: String, required: true }, ref: { type: String, required: true } },
          { _id: false },
        ),
      ],
      required: true,
    },
    fingerprint: { type: String },
    deadline: { type: Date },
    prepared: {
      type: [
        new Schema(
          { kind: { type: String, required: true }, ref: String, text: String },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    state: { type: String, enum: matterStates, required: true },
    stateAt: { type: Date, required: true },
    returnAt: { type: Date },
    over: { type: Boolean },
    expiresAt: { type: Date, required: true, expires: 0 },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

matterSchema.index({ user: 1, key: 1, tenantId: 1 }, { unique: true });
matterSchema.index({ user: 1, voice: 1 });
