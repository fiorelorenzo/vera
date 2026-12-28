import type { Types } from 'mongoose';
import type { PersonAgentFields, PersonAgentRecord } from '~/types';
import { OWN_AGENT_PREFIX } from '~/tenant/ownAgentDoor';
import { createIndexesWithRetry } from '~/utils/retry';
import { installationWork } from '~/tenant/door';

export { OWN_AGENT_PREFIX };

/**
 * The agents people make for themselves. Every method takes the person who asks and reaches their records alone: another
 * person's agent is not found. Errors of the unique indexes (code 11000) are the caller's to tell apart.
 */
export interface PersonAgentMethods {
  listPersonAgents: (userId: string) => Promise<PersonAgentRecord[]>;
  /**
   * The saved agent an agent of the old builder becomes, under the id its document was marked with: written once, and left as
   * it is where it is already there, so that a move stopped half way is finished and never makes two.
   */
  importPersonAgent: (
    userId: string,
    id: string,
    fields: PersonAgentFields,
    createdAt: Date,
  ) => Promise<PersonAgentRecord>;
  /** Every record of theirs, the draft included, in one indexed read. */
  listPersonAgentRecords: (userId: string) => Promise<PersonAgentRecord[]>;
  getPersonAgent: (userId: string, id: string) => Promise<PersonAgentRecord | null>;
  getPersonAgentDraft: (userId: string) => Promise<PersonAgentRecord | null>;
  replacePersonAgentDraft: (
    userId: string,
    fields: PersonAgentFields,
    draftOf?: string,
  ) => Promise<PersonAgentRecord>;
  /** With `draftId`, only that draft: null where another is in its place. */
  updatePersonAgentDraft: (
    userId: string,
    changes: Partial<PersonAgentFields>,
    draftId?: string,
  ) => Promise<PersonAgentRecord | null>;
  /** The draft as read becomes a live agent; null when it changed or went away since. */
  publishPersonAgentDraft: (
    userId: string,
    draft: PersonAgentRecord,
    fields: PersonAgentFields,
  ) => Promise<PersonAgentRecord | null>;
  /** With `updatedAt`, only while the agent is still as saved then. */
  updatePersonAgent: (
    userId: string,
    id: string,
    fields: PersonAgentFields,
    updatedAt?: Date,
  ) => Promise<PersonAgentRecord | null>;
  /** Drops the draft; with `draft`, only while it is still as read. */
  deletePersonAgentDraft: (userId: string, draft?: PersonAgentRecord) => Promise<boolean>;
  /**
   * Puts `to` (none clears it) as the conversation of the draft's trial, only while it is still `from`: false where another
   * turn got there first or the draft is gone. The draft is not counted as changed.
   */
  bindPersonAgentTrial: (
    userId: string,
    draftId: string,
    from: string | undefined,
    to: string | undefined,
  ) => Promise<boolean>;
  /** Deletes a live agent and the draft editing it. */
  deletePersonAgent: (userId: string, id: string) => Promise<boolean>;
  /** Everything of theirs, the agent documents written from the records included, for the erasure of their account. */
  deleteUserPersonAgents: (userId: string) => Promise<void>;
}

/** The category of the agent holding the base of people's own agents. The sync writes it (`render-prompt.mjs`, `BASE_AGENT_CATEGORY`). */
export const OWN_BASE_CATEGORY = 'own-base';
/** The category of the document of a draft on trial: in no list and nothing to schedule. */
export const OWN_DRAFT_CATEGORY = 'own-draft';

export interface PersonAgentDeps {
  /** Deletes an agent document with its grants. */
  deleteAgent: (filter: { id: string }) => Promise<unknown>;
}

interface StoredPersonAgent extends Omit<PersonAgentFields, 'look' | 'answer'> {
  _id: Types.ObjectId;
  state: PersonAgentRecord['state'];
  draftOf?: Types.ObjectId;
  trial?: PersonAgentRecord['trial'];
  look?: PersonAgentFields['look'];
  answer?: PersonAgentFields['answer'];
  createdAt: Date;
  updatedAt: Date;
}

const toRecord = (stored: StoredPersonAgent): PersonAgentRecord => ({
  id: stored._id.toString(),
  state: stored.state,
  ...(stored.draftOf && { draftOf: stored.draftOf.toString() }),
  ...(stored.trial && { trial: stored.trial }),
  name: stored.name,
  description: stored.description,
  look: stored.look ?? {},
  answer: stored.answer ?? {},
  instructions: stored.instructions,
  model: stored.model ?? null,
  connectors: stored.connectors.map(({ server, level }) => ({ server, level })),
  createdAt: stored.createdAt,
  updatedAt: stored.updatedAt,
});

/** Two names that read the same are the same, their case and spaces aside. */
export const personAgentNameKey = (name: string): string =>
  name.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function createPersonAgentMethods(
  mongoose: typeof import('mongoose'),
  deps: PersonAgentDeps,
): PersonAgentMethods {
  let indexes: Promise<void> | null = null;

  /** The unique indexes are the limits of two writes at once: built before the first write, `MONGO_AUTO_INDEX` or not. */
  function ensureIndexes(): Promise<void> {
    indexes ??= createIndexesWithRetry(mongoose.models.PersonAgent).catch((error) => {
      indexes = null;
      throw error;
    });
    return indexes;
  }

  /** Whose records a call reaches. The owner is read here alone, so that a team can be one later. */
  const ownedBy = (userId: string) => ({ user: new mongoose.Types.ObjectId(userId) });
  const isId = (id: string) => mongoose.isObjectIdOrHexString(id);

  async function findOne(filter: object): Promise<PersonAgentRecord | null> {
    const stored = await mongoose.models.PersonAgent.findOne(filter).lean<StoredPersonAgent>();
    return stored ? toRecord(stored) : null;
  }

  async function updateOne(
    filter: object,
    set: object,
    unset?: object,
  ): Promise<PersonAgentRecord | null> {
    await ensureIndexes();
    const stored = await mongoose.models.PersonAgent.findOneAndUpdate(
      filter,
      { $set: set, ...(unset && { $unset: unset }) },
      { new: true },
    ).lean<StoredPersonAgent>();
    return stored ? toRecord(stored) : null;
  }

  async function listPersonAgents(userId: string): Promise<PersonAgentRecord[]> {
    const stored = await mongoose.models.PersonAgent.find({ ...ownedBy(userId), state: 'live' })
      .sort({ createdAt: 1 })
      .lean<StoredPersonAgent[]>();
    return stored.map(toRecord);
  }

  async function listPersonAgentRecords(userId: string): Promise<PersonAgentRecord[]> {
    const stored = await mongoose.models.PersonAgent.find(ownedBy(userId))
      .sort({ state: 1, createdAt: 1 })
      .lean<StoredPersonAgent[]>();
    return stored.map(toRecord);
  }

  async function getPersonAgent(userId: string, id: string) {
    return isId(id) ? findOne({ _id: id, ...ownedBy(userId), state: 'live' }) : null;
  }

  async function getPersonAgentDraft(userId: string) {
    return findOne({ ...ownedBy(userId), state: 'draft' });
  }

  async function importPersonAgent(
    userId: string,
    id: string,
    fields: PersonAgentFields,
    createdAt: Date,
  ): Promise<PersonAgentRecord> {
    await ensureIndexes();
    await mongoose.models.PersonAgent.updateOne(
      { _id: id, ...ownedBy(userId) },
      {
        $setOnInsert: {
          ...fields,
          state: 'live',
          nameKey: personAgentNameKey(fields.name),
          createdAt,
          updatedAt: createdAt,
        },
      },
      { upsert: true, timestamps: false },
    );
    const stored = await findOne({ _id: id, ...ownedBy(userId) });
    if (!stored) {
      throw new Error(`the imported agent ${id} was not written`);
    }
    return stored;
  }

  async function replacePersonAgentDraft(
    userId: string,
    fields: PersonAgentFields,
    draftOf?: string,
  ): Promise<PersonAgentRecord> {
    await ensureIndexes();
    const PersonAgent = mongoose.models.PersonAgent;
    const insert = async () => {
      await PersonAgent.deleteMany({ ...ownedBy(userId), state: 'draft' });
      const created = await PersonAgent.create({
        ...fields,
        ...ownedBy(userId),
        state: 'draft',
        ...(draftOf && { draftOf }),
      });
      return toRecord(created.toObject() as unknown as StoredPersonAgent);
    };
    try {
      return await insert();
    } catch (error) {
      /* Another draft landed between the two writes: the later asking wins. */
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
      return insert();
    }
  }

  async function updatePersonAgentDraft(
    userId: string,
    changes: Partial<PersonAgentFields>,
    draftId?: string,
  ) {
    if (draftId !== undefined && !isId(draftId)) {
      return null;
    }
    return updateOne(
      { ...ownedBy(userId), state: 'draft', ...(draftId && { _id: draftId }) },
      changes,
    );
  }

  async function publishPersonAgentDraft(
    userId: string,
    draft: PersonAgentRecord,
    fields: PersonAgentFields,
  ) {
    return updateOne(
      { _id: draft.id, ...ownedBy(userId), state: 'draft', updatedAt: draft.updatedAt },
      { ...fields, state: 'live', nameKey: personAgentNameKey(fields.name) },
      { trial: 1 },
    );
  }

  async function updatePersonAgent(
    userId: string,
    id: string,
    fields: PersonAgentFields,
    updatedAt?: Date,
  ) {
    return isId(id)
      ? updateOne(
          { _id: id, ...ownedBy(userId), state: 'live', ...(updatedAt && { updatedAt }) },
          { ...fields, nameKey: personAgentNameKey(fields.name) },
        )
      : null;
  }

  async function deletePersonAgentDraft(userId: string, draft?: PersonAgentRecord) {
    const result = await mongoose.models.PersonAgent.deleteOne({
      ...ownedBy(userId),
      state: 'draft',
      ...(draft && { _id: draft.id, updatedAt: draft.updatedAt }),
    });
    return result.deletedCount > 0;
  }

  async function bindPersonAgentTrial(
    userId: string,
    draftId: string,
    from: string | undefined,
    to: string | undefined,
  ) {
    if (!isId(draftId)) {
      return false;
    }
    const result = await mongoose.models.PersonAgent.updateOne(
      /* `null` matches a field that is not there. */
      { _id: draftId, ...ownedBy(userId), state: 'draft', trial: from ?? null },
      to ? { $set: { trial: to } } : { $unset: { trial: 1 } },
      { timestamps: false },
    );
    return result.matchedCount > 0;
  }

  async function deletePersonAgent(userId: string, id: string) {
    if (!isId(id)) {
      return false;
    }
    const PersonAgent = mongoose.models.PersonAgent;
    const result = await PersonAgent.deleteOne({ _id: id, ...ownedBy(userId), state: 'live' });
    if (result.deletedCount === 0) {
      return false;
    }
    await PersonAgent.deleteMany({ ...ownedBy(userId), state: 'draft', draftOf: id });
    return true;
  }

  async function deleteUserPersonAgents(userId: string) {
    /* Whoever asks, the person or an administrator: their documents are written by nobody else. */
    await installationWork('erasure', async () => {
      /* The person only views their documents, so the sweep of the agents they own does not reach them. */
      const documents = await mongoose.models.Agent.find(
        { author: ownedBy(userId).user, id: { $regex: `^${OWN_AGENT_PREFIX}` } },
        { id: 1 },
      ).lean<{ id: string }[]>();
      for (const { id } of documents) {
        await deps.deleteAgent({ id });
      }
    });
    await mongoose.models.PersonAgent.deleteMany(ownedBy(userId));
  }

  return {
    importPersonAgent,
    listPersonAgents,
    listPersonAgentRecords,
    getPersonAgent,
    getPersonAgentDraft,
    replacePersonAgentDraft,
    updatePersonAgentDraft,
    publishPersonAgentDraft,
    updatePersonAgent,
    deletePersonAgentDraft,
    bindPersonAgentTrial,
    deletePersonAgent,
    deleteUserPersonAgents,
  };
}
