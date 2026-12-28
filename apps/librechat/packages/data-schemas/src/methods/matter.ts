import type { Model } from 'mongoose';
import type { IMatter, MatterStanding, MatterWrite } from '~/types';

/** The kind of a source that is a chat, named by its conversation id: the value stored since rc.81, so it keeps its name. */
export const CHAT_SOURCE = 'topic';

/**
 * Removes the person's matters that rest on one of these chats and nothing else, which the chats' deletion calls: a matter
 * carries its chat's title and words. One with another source stays.
 */
export async function deleteChatMatters(
  mongoose: typeof import('mongoose'),
  user: string,
  conversationIds: string[],
): Promise<void> {
  await mongoose.models.Matter?.deleteMany({
    user: String(user),
    sources: { $size: 1 },
    'sources.0.kind': CHAT_SOURCE,
    'sources.0.ref': { $in: conversationIds },
  });
}

export interface MatterMethods {
  /** The matters of one voice of a person. The voice is required: no voice reads another's. */
  getVoiceMatters: (user: string, voice: string) => Promise<IMatter[]>;
  /** Every voice's matters of the person: for the last pass and the person's screen, never for a round. */
  getPersonMatters: (user: string) => Promise<IMatter[]>;
  /** Where the matters under `keys` stand, without a word of them. */
  getMatterStandings: (user: string, keys: string[]) => Promise<MatterStanding[]>;
  /** Writes the person's matter under `key`, creating it when there is none. */
  saveMatter: (user: string, key: string, write: MatterWrite) => Promise<void>;
  /** Changes a matter the person has: false when they have none under `key`. */
  updateMatter: (user: string, key: string, write: MatterWrite) => Promise<boolean>;
  /** Puts off the removal of the matters under `keys` to `until`; one that lasts longer already is left. */
  extendMatters: (user: string, keys: string[], until: Date) => Promise<void>;
  deleteMattersByUser: (user: string) => Promise<number>;
  /** `deleteChatMatters` for the caller that wrote a matter while its chat was being deleted. */
  deleteChatMatters: (user: string, conversationIds: string[]) => Promise<void>;
}

const updateOf = ({ set, unset, insert }: MatterWrite) => ({
  $set: set,
  ...(unset && Object.keys(unset).length > 0 ? { $unset: unset } : {}),
  ...(insert ? { $setOnInsert: insert } : {}),
});

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Matters"). Every query carries the person. */
export function createMatterMethods(mongoose: typeof import('mongoose')): MatterMethods {
  const matters = () => mongoose.models.Matter as Model<IMatter>;
  const owned = (user: string) => {
    if (!user) {
      throw new Error('matters: a person is required');
    }
    return { user: String(user) };
  };

  return {
    deleteChatMatters: (user, conversationIds) =>
      deleteChatMatters(mongoose, user, conversationIds),
    async getPersonMatters(user) {
      return matters()
        .find({ ...owned(user) })
        .lean<IMatter[]>();
    },
    async getVoiceMatters(user, voice) {
      if (!voice) {
        throw new Error('matters: an agent is required');
      }
      return matters()
        .find({ ...owned(user), voice: String(voice) })
        .lean<IMatter[]>();
    },
    async getMatterStandings(user, keys) {
      if (keys.length === 0) {
        return [];
      }
      return matters()
        .find({ ...owned(user), key: { $in: keys } })
        .select({ _id: 0, key: 1, state: 1, returnAt: 1, over: 1, fingerprint: 1 })
        .lean<MatterStanding[]>();
    },
    async saveMatter(user, key, write) {
      const save = () =>
        matters().updateOne({ ...owned(user), key }, updateOf(write), {
          upsert: true,
          runValidators: true,
        });
      try {
        await save();
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) {
          throw error;
        }
        /** Another writer created it between the match and the insert: it is matched now. */
        await save();
      }
    },
    async updateMatter(user, key, write) {
      const result = await matters().updateOne({ ...owned(user), key }, updateOf(write), {
        runValidators: true,
      });
      return result.matchedCount > 0;
    },
    async extendMatters(user, keys, until) {
      await matters().updateMany(
        { ...owned(user), key: { $in: keys } },
        { $max: { expiresAt: until } },
      );
    },
    async deleteMattersByUser(user) {
      const result = await matters().deleteMany(owned(user));
      return result.deletedCount;
    },
  };
}
