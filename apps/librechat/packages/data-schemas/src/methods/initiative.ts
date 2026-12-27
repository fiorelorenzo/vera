import type { Model } from 'mongoose';
import type {
  IInitiativeCheck,
  IInitiativeCursor,
  IInitiativePending,
  IInitiativeRound,
  IInitiativeResult,
  IInitiativeBrief,
} from '~/types';

/** The most rounds asked for that are kept of one person. */
const KEPT_ROUNDS = 50;

export interface InitiativeCheckMethods {
  /**
   * Takes the person's next check: their record when the last one was claimed at or before `dueBefore`, null when it is not due or
   * another process took it. One write, so two heads never check one person at once.
   */
  claimInitiativeCheck: (
    user: string,
    dueBefore: Date,
    now: Date,
  ) => Promise<IInitiativeCheck | null>;
  /** What a claimed check saw, the rounds still to ask, and the person's local day once its start had its rounds. */
  saveInitiativeCheck: (
    user: string,
    found: {
      cursors?: IInitiativeCursor[];
      pending?: IInitiativePending[];
      visits?: IInitiativeCheck['visits'];
      day?: string;
      brief?: IInitiativeBrief;
      pushed?: IInitiativeCheck['pushed'];
      listedAt?: Date;
    },
  ) => Promise<void>;
  addInitiativeRound: (user: string, round: IInitiativeRound) => Promise<void>;
  /** How the round asked for `voice` at `at` ended, and what it cost. */
  endInitiativeRound: (
    user: string,
    round: Pick<IInitiativeRound, 'voice' | 'at'>,
    result: IInitiativeResult,
  ) => Promise<void>;
  getInitiativeCheck: (user: string) => Promise<IInitiativeCheck | null>;
  clearInitiativeBrief: (user: string) => Promise<void>;
  deleteInitiativeCheckByUser: (user: string) => Promise<void>;
}

/** TENANT-ONLY (docs/develop/head/new-chat.md, "Initiative"). Every query carries the person. */
export function createInitiativeCheckMethods(
  mongoose: typeof import('mongoose'),
): InitiativeCheckMethods {
  const checks = () => mongoose.models.InitiativeCheck as Model<IInitiativeCheck>;

  return {
    async claimInitiativeCheck(user, dueBefore, now) {
      try {
        return await checks()
          .findOneAndUpdate(
            {
              user,
              $or: [{ checkedAt: { $exists: false } }, { checkedAt: { $lte: dueBefore } }],
            },
            { $set: { checkedAt: now } },
            { upsert: true, new: true },
          )
          .lean<IInitiativeCheck>();
      } catch (error) {
        /** The record exists and is not due, so the upsert meets the unique index: somebody else's check. */
        if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
          return null;
        }
        throw error;
      }
    },
    async saveInitiativeCheck(user, found) {
      await checks().updateOne({ user }, { $set: found }, { runValidators: true });
    },
    async getInitiativeCheck(user) {
      return checks().findOne({ user }).lean<IInitiativeCheck>();
    },
    async clearInitiativeBrief(user) {
      await checks().updateOne({ user }, { $unset: { brief: '' } });
    },
    async addInitiativeRound(user, round) {
      await checks().updateOne(
        { user },
        { $push: { rounds: { $each: [round], $slice: -KEPT_ROUNDS } } },
        { runValidators: true },
      );
    },
    async endInitiativeRound(user, { voice, at }, result) {
      const set = Object.fromEntries(
        Object.entries(result)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => [`rounds.$.${key}`, value]),
      );
      await checks().updateOne({ user, rounds: { $elemMatch: { voice, at } } }, { $set: set });
    },
    async deleteInitiativeCheckByUser(user) {
      await checks().deleteMany({ user });
    },
  };
}
