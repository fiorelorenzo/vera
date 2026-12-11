/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * A coding-agent run's spend enters the same `transactions` ledger a chat turn's does (LOR-704). The dispatch
 * server reports a run's `usage` once it ended (`head_list_runs`, `usage` on the row); the head sees that when
 * the person's run list is read (`routes/tenantRuns.js`) and writes the rows then, tagged with the run, its
 * conversation and project, the person who owns it and the model's provider (`TENANT_MODEL_PROVIDERS`, else
 * `coding-agent`). A person's list is the only place the head learns of a run, so a run that is still going when
 * their list is read is watched: that person's list is read again every `WATCH_MS` until nothing of theirs is live,
 * so the rows land even when the tab that started the run was closed.
 *
 * Idempotent by the run's identifier: the ledger's unique index on `(runId, tokenType, context)` turns a second
 * ingestion into a duplicate key, which the writer counts as "already there", so a restart, two devices or two
 * heads never write a run twice. The set of runs this process already wrote only spares the database the lookup.
 */
const { logger } = require('@librechat/data-schemas');
const { prepareRunLedgerDocs } = require('@librechat/api');

/** The dispatch layer's own truth for "still going" (`LIVE_STATES` in `tenantRuns.js`), unless usage says it ended. */
const LIVE_STATES = new Set(['starting', 'running']);
const WATCH_MS = Number(process.env.TENANT_RUN_LEDGER_WATCH_MS ?? 30_000);
/** Bound on the runs remembered as written: a process that lives for months must not grow without limit. */
const REMEMBERED_RUNS = 5000;

/**
 * @param {object} deps
 * @param {(user: object) => Promise<object[]>} deps.listRuns the person's runs, as `head_list_runs` answers
 * @param {(docs: object[]) => Promise<number>} deps.insertRows `insertRunTransactions`
 * @param {(user: string, conversationId: string) => Promise<{ chatProjectId?: string } | null>} deps.getConvo
 * @param {import('@librechat/api').PricingFns} deps.pricing
 * @param {number} [deps.watchMs]
 */
function createRunLedger({ listRuns, insertRows, getConvo, pricing, watchMs = WATCH_MS }) {
  /** @type {Set<string>} */
  const written = new Set();
  /** @type {Map<string, NodeJS.Timeout>} user id -> its watcher */
  const watchers = new Map();

  const remember = (key) => {
    written.add(key);
    if (written.size > REMEMBERED_RUNS) {
      written.delete(written.values().next().value);
    }
  };

  /** The agent's usage is on the record from the moment it ended, even while an issue run's `state` stays `running`
   * until its PR merges, so the usage, not the state, says the run is over. */
  const hasUsage = (run) =>
    run?.identifier != null && run.usage != null && typeof run.usage === 'object';
  const isLive = (run) => LIVE_STATES.has(run?.state) && !hasUsage(run);

  async function projectOf(user, conversationId) {
    if (!conversationId) {
      return null;
    }
    try {
      return (await getConvo(String(user.id), conversationId))?.chatProjectId ?? null;
    } catch (error) {
      logger.warn('[tenantRunLedger] could not read the run conversation', error);
      return null;
    }
  }

  /**
   * Writes the ledger rows of every ended run of `user` in `runs` that has usage and was not written yet.
   * Resolves to the number of rows written; never rejects (a failure is logged and tried again on the next read).
   * @param {{ id: string }} user the run's owner: a person's list holds only their own runs
   * @param {object[]} runs
   * @param {{ transactions?: object }} [options]
   */
  async function ingest(user, runs, { transactions } = {}) {
    let rows = 0;
    for (const run of Array.isArray(runs) ? runs : []) {
      const key = `${user.id}:${run?.identifier}`;
      if (!hasUsage(run) || written.has(key)) {
        continue;
      }
      try {
        const docs = prepareRunLedgerDocs({
          user: String(user.id),
          runId: String(run.identifier),
          conversationId: run.conversationId ?? null,
          projectId: await projectOf(user, run.conversationId),
          usage: run.usage,
          pricing,
          transactions,
        });
        rows += await insertRows(docs);
        remember(key);
      } catch (error) {
        logger.error(
          `[tenantRunLedger] could not write the ledger rows of run ${run.identifier}`,
          error,
        );
      }
    }
    return rows;
  }

  function stopWatching(userId) {
    clearInterval(watchers.get(userId));
    watchers.delete(userId);
  }

  /**
   * Called with a person's run list each time it is read: writes what ended and, while any run of theirs is
   * still live, reads their list again every `watchMs` until none is.
   * @param {{ id: string }} user
   * @param {object[]} runs
   * @param {{ transactions?: object }} [options]
   */
  function observe(user, runs, options = {}) {
    const ingested = ingest(user, runs, options);
    const userId = String(user.id);
    const live = (Array.isArray(runs) ? runs : []).some(isLive);
    if (live && !watchers.has(userId)) {
      const timer = setInterval(async () => {
        try {
          const fresh = await listRuns(user);
          await ingest(user, fresh, options);
          if (!fresh.some(isLive)) {
            stopWatching(userId);
          }
        } catch (error) {
          logger.warn('[tenantRunLedger] watching the runs failed; trying again', error);
        }
      }, watchMs);
      timer.unref?.();
      watchers.set(userId, timer);
    }
    return ingested;
  }

  return {
    ingest,
    observe,
    watching: () => [...watchers.keys()],
    stopAll: () => [...watchers.keys()].forEach(stopWatching),
  };
}

let shared;

/** The process's ledger, wired to the head's own database and the dispatch client. */
function runLedger() {
  if (!shared) {
    const db = require('~/models');
    const { listRuns } = require('~/server/services/TenantDispatchClient');
    shared = createRunLedger({
      listRuns,
      insertRows: db.insertRunTransactions,
      getConvo: db.getConvo,
      pricing: { getMultiplier: db.getMultiplier, getCacheMultiplier: db.getCacheMultiplier },
    });
  }
  return shared;
}

module.exports = { createRunLedger, runLedger, LIVE_STATES };
