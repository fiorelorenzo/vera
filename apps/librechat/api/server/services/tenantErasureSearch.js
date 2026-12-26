/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * The person's documents in the search indexes. The delete hooks of the models only log a failure, so an erasure removes them itself,
 * waits for the index to say so, and counts what is left. It runs before the cascade: while the rows are still in the database, a
 * failure is tried again.
 */
const mongoose = require('mongoose');

const INDEXES = ['convos', 'messages'];
const TASK_TIMEOUT_MS = 60_000;

const filterOf = (userId) => `user = "${userId}"`;

/** Whether anything of theirs was ever put in an index, told by the rows themselves. */
async function indexed(userId) {
  const { Conversation, Message } = mongoose.models;
  const found = await Promise.all(
    [Conversation, Message].map((model) =>
      model.collection.countDocuments({ user: userId, _meiliIndex: true }, { limit: 1 }),
    ),
  );
  return found.some((count) => count > 0);
}

/**
 * @param {{ host?: string, apiKey?: string, client?: (options: object) => object }} [options]
 */
function createSearchEraser({
  host = process.env.MEILI_HOST,
  apiKey = process.env.MEILI_MASTER_KEY,
  client,
} = {}) {
  const open = () => {
    if (client) {
      return client({ host, apiKey });
    }
    const { MeiliSearch } = require('meilisearch');
    return new MeiliSearch({ host, apiKey });
  };

  /** How many documents of theirs the indexes hold. An index that was never made holds none. */
  async function count(userId) {
    if (!host) {
      return 0;
    }
    const meili = open();
    let total = 0;
    for (const name of INDEXES) {
      try {
        total += (await meili.index(name).getDocuments({ filter: filterOf(userId), limit: 1 }))
          .total;
      } catch (error) {
        if (error?.code !== 'index_not_found' && error?.cause?.code !== 'index_not_found') {
          throw error;
        }
      }
    }
    return total;
  }

  /** Removes them; throws `search_off` when the index holds their text and search is switched off. */
  async function erase(userId) {
    if (!host) {
      if (await indexed(userId)) {
        throw new Error('search_off');
      }
      return 0;
    }
    const meili = open();
    const before = await count(userId);
    for (const name of INDEXES) {
      const task = await meili.index(name).deleteDocuments({ filter: filterOf(userId) });
      const done = await meili.waitForTask(task.taskUid, { timeOutMs: TASK_TIMEOUT_MS });
      if (done.status !== 'succeeded' && done.error?.code !== 'index_not_found') {
        throw new Error(`search: ${done.error?.message ?? done.status}`);
      }
    }
    return before;
  }

  return { erase, count };
}

module.exports = { createSearchEraser };
