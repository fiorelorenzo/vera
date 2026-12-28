/** TENANT-ONLY: teams (models/team.ts). */
import type { Model } from 'mongoose';
import type { ITeam } from '~/models/team';
import { createIndexesWithRetry } from '~/utils/retry';

export interface TeamMethods {
  ensureHomeTeam: () => Promise<void>;
}

export function createTeamMethods(mongoose: typeof import('mongoose')): TeamMethods {
  /** The installation's own team, made once: a second start finds it, and two starting together leave one. */
  async function ensureHomeTeam(): Promise<void> {
    const Team = mongoose.models.VeraTeam as Model<ITeam>;
    /* The unique index is what keeps one: two heads start together in an update, and it may not be there yet. */
    await createIndexesWithRetry(Team);
    try {
      await Team.updateOne({ kind: 'home' }, { $setOnInsert: { kind: 'home' } }, { upsert: true });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
    }
  }

  return { ensureHomeTeam };
}
