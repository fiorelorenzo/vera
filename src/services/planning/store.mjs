// Where plans live: the `veraplans` collection of the head's database, so the backup carries them and several processes may
// write them. A change names the revision it was made on and is made again when another landed first, so two answers, two
// ticks or two replicas never overwrite each other.
import { ownedBy } from "../../tenant/scope.mjs";
import { settle } from "./plan.mjs";
import { fromFlat } from "./tree.mjs";

export const COLLECTION = "veraplans";
const MOST = 200;
const ATTEMPTS = 8;

const toPlan = ({ _id, ...doc }) => ({ id: _id, ...doc, ...(doc.proposal ? { proposal: fromFlat(doc.proposal) } : {}) });

/**
 * @param {object} [deps]
 * @param {{ db: () => Promise<any> }} [deps.mongo] the head's database as the served tenant's (`createMongo`)
 * @param {() => Promise<object>} [deps.collection] - a MongoDB collection (or what a test stands in for one)
 * @param {() => number} [deps.now]
 */
export function createPlanStore({ collection, mongo = null, now = Date.now } = {}) {
  let indexed = null;
  const plans =
    collection ??
    (async () => {
      const found = (await mongo.db()).collection(COLLECTION);
      indexed ??= Promise.all([found.createIndex({ done: 1 }), found.createIndex({ project: 1 }), found.createIndex({ by: 1 }), found.createIndex({ conversationId: 1 })]).catch(() => (indexed = null));
      await indexed;
      return found;
    });

  /* A page shows the newest; the tick and an erasure take every one. */
  const find = async (filter, { all = false } = {}) => {
    const cursor = (await plans()).find(filter).sort({ updatedAt: -1 });
    return (await (all ? cursor : cursor.limit(MOST)).toArray()).map(toPlan);
  };

  return {
    async create(plan) {
      ownedBy(plan.by);
      const { id, ...doc } = settle({ ...plan, revision: 1, createdAt: now(), updatedAt: now() });
      await (await plans()).insertOne({ _id: id, ...doc });
      return { id, ...doc };
    },
    async get(id) {
      const doc = await (await plans()).findOne({ _id: id });
      return doc ? toPlan(doc) : null;
    },
    /** `{ done: false }`, `{ project }`, `{ by }`, `{ conversationId, by }`: newest first, at most `MOST` unless `all`. */
    find,
    /**
     * `apply(plan)` changes the plan in place and answers `false` to leave it as it is. Answers the plan as it is afterwards,
     * or null when there is none. `apply` may run more than once.
     */
    async change(id, apply) {
      const all = await plans();
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const doc = await all.findOne({ _id: id });
        if (!doc) return null;
        const plan = toPlan(structuredClone(doc));
        if (apply(plan) === false) return toPlan(doc);
        settle(plan);
        const { id: _id, ...next } = { ...plan, revision: doc.revision + 1, updatedAt: now() };
        const { matchedCount } = await all.replaceOne({ _id: id, revision: doc.revision }, { _id: id, ...next });
        if (matchedCount === 1) return { id, ...next };
      }
      throw new Error(`plan ${id} is being changed by too many writers`);
    },
    /** The plans that name nobody, given to `owner` (`../../erasure/unowned.mjs`); how many there were. */
    async adoptUnowned(owner) {
      const { modifiedCount } = await (await plans()).updateMany({ $or: [{ by: null }, { by: "" }] }, { $set: { by: owner } });
      return modifiedCount;
    },
    /** What erasing a person removes here: every plan they started. */
    async erasePerson(userId) {
      const { deletedCount } = await (await plans()).deleteMany({ by: userId });
      return deletedCount;
    },
    close: () => mongo?.close(),
  };
}
