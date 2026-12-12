import { Schema } from 'mongoose';
import type { IHookSettingsDocument } from '~/types';

/**
 * TENANT-ONLY (LOR-945, docs/head/machines.md, "Machines"). What the product's hooks are configured with, kept in Vera once for all of a person's machines (the `vera` client writes it
 * into `~/.config/vera/hooks.json` at every sync). One row per person.
 */
export const hookSettingsSchema: Schema<IHookSettingsDocument> = new Schema<IHookSettingsDocument>(
  {
    user: { type: String, required: true, immutable: true },
    /** The Gmail format check: the mailboxes (Vera connector names) whose signature carries no name, so the agent may type its own closing. */
    gmail: {
      typedClosingServers: { type: [{ type: String, maxlength: 63 }], default: [] },
    },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

hookSettingsSchema.index({ user: 1, tenantId: 1 }, { unique: true });
