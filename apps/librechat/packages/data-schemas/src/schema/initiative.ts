import { Schema } from 'mongoose';
import type { IInitiativeCheckDocument } from '~/types';

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Initiative"). */
export const initiativeCheckSchema: Schema<IInitiativeCheckDocument> =
  new Schema<IInitiativeCheckDocument>({
    user: { type: String, required: true, immutable: true },
    checkedAt: { type: Date },
    day: { type: String },
    cursors: {
      type: [new Schema({ key: { type: String, required: true }, seen: [String] }, { _id: false })],
      default: [],
    },
    /** What the daily visits keep (`services/initiative/visits.js`): hashes of a page's lines, never its text. */
    visits: {
      type: [
        new Schema(
          {
            key: { type: String, required: true },
            server: String,
            voice: String,
            name: String,
            day: String,
            at: Date,
            outcome: String,
            stamp: String,
            out: Boolean,
            gone: Boolean,
            matter: String,
            lines: [String],
            truncated: Boolean,
            tried: Date,
            told: String,
            untold: Boolean,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    pending: {
      type: [
        new Schema(
          {
            voice: { type: String, required: true },
            reason: { type: String, enum: ['new', 'day'], required: true },
            news: [new Schema({ kind: String, count: Number }, { _id: false })],
            retried: { type: Boolean },
            items: [
              new Schema(
                {
                  kind: String,
                  id: String,
                  key: String,
                  /** The source it came from, so a waiting round drops what its voice no longer reads. */
                  from: String,
                  again: Boolean,
                  quiet: Boolean,
                },
                { _id: false },
              ),
            ],
            others: [new Schema({ kind: String, id: String, from: String }, { _id: false })],
            /** The daily visits whose page changed, by their key. */
            pages: { type: [String], default: undefined },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    rounds: {
      type: [
        new Schema(
          {
            voice: { type: String, required: true },
            reason: { type: String, enum: ['new', 'day'], required: true },
            news: [new Schema({ kind: String, count: Number }, { _id: false })],
            at: { type: Date, required: true },
            ended: String,
            limit: String,
            calls: Number,
            promptTokens: Number,
            cacheReadTokens: Number,
            unseen: Number,
            completionTokens: Number,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    /** Written by the last pass alone and read for the person's screen: never part of a matter. */
    brief: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          order: [String],
          groups: [new Schema({ keys: [String], note: String }, { _id: false })],
          line: {
            type: new Schema({ text: String, keys: [String] }, { _id: false }),
            default: null,
          },
          urgent: [
            new Schema(
              { key: String, private: Boolean, held: Boolean, at: Date, day: String },
              { _id: false },
            ),
          ],
        },
        { _id: false },
      ),
    },
    /** When the person last read the new chat's list. */
    listedAt: { type: Date },
    /** What was pushed to the phone, so it is pushed once. */
    pushed: {
      type: [
        new Schema(
          { key: String, deadline: Date, at: { type: Date, required: true }, seen: Boolean },
          { _id: false },
        ),
      ],
      default: [],
    },
    tenantId: { type: String, index: true },
  });

initiativeCheckSchema.index({ user: 1, tenantId: 1 }, { unique: true });
