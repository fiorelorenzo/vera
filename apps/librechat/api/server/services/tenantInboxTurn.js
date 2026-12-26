const { logger } = require('@librechat/data-schemas');

/**
 * Product patch: where an inbox post lands relative to the turn it interrupted (docs/develop/head/notifications.md,
 * "The inbox: an announcement is never a sibling of an answer").
 *
 * `POST /api/tenant/inbox` chooses the thread's leaf as the new message's parent. While a turn is
 * answering, the leaf is the person's own message: the answer is saved only when the turn ends, so
 * an announcement posted in the meantime (dispatch says "task started" from inside the turn that
 * started it) became a second child of that message, a sibling of the answer, and the answer
 * showed "2 / 2" with the announcement hidden behind "1 / 2". Measured 2026-10-19: the
 * announcement was saved 8 and 15 seconds before the answer, with the same parent.
 *
 * So a post waits until the answer of the turn that is running is saved (or the turn is over
 * without one), and only then picks its parent. Two things make that safe to hold:
 *  - the route answers the sender at once (202), because the turn can be waiting on the very call
 *    that posted (a tool call whose result comes after the announcement), and
 *  - posts for one conversation run one after the other, so two that wait together do not both
 *    pick the same leaf and become siblings of each other.
 *
 * What a wait does not survive: the api restarting. The held post is memory, not a record, and is
 * lost with the process; the push the sender sent for it already reached the phone. A turn that
 * never ends releases the post after `maxWaitMs`, which lands it under the leaf it finds, the
 * behaviour before this existed.
 */

const TIMING = {
  /** How often the turn is looked at while a post waits for it. */
  pollMs: 1000,
  /** The longest a post waits for one turn, so a job that is stuck cannot hold it for good. */
  maxWaitMs: 30 * 60 * 1000,
  /**
   * After a turn ended, the open tab is still rewriting its own copy of the thread from the
   * stream's last event, which would erase a message appended a moment before it; this is the
   * margin for that, best effort. The server's thread is right either way.
   */
  settleMs: 1000,
};

/** A job in these states is a turn that has not finished answering. */
const ANSWERING = new Set(['running', 'requires_action']);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {(conversationId: string) => Promise<object | null | undefined>} deps.getJob The
 *   generation job of a conversation (its stream id is its conversation id)
 * @param {(conversationId: string, userId: string, messageId: string) => Promise<boolean>} deps.isSaved
 *   Whether a message of the conversation is stored
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {typeof TIMING} [deps.timing]
 */
function createInboxOrder({ getJob, isSaved, sleep = realSleep, now = Date.now, timing = TIMING }) {
  /** conversationId -> the tail of the posts waiting for or running in it */
  const queues = new Map();
  /**
   * conversationId -> the turn the waiting posts are held by: when the first of them started to wait,
   * and whether the budget for that turn is spent. Shared by every post of the conversation, so a turn
   * that never answers costs `maxWaitMs` once, not once per queued post. Forgotten when no turn holds.
   */
  const held = new Map();

  /**
   * The key of the turn of `userId` that is answering in the conversation and has not saved its
   * answer, or null. A turn that was stopped or failed is still answering until its partial answer
   * is saved (`terminalPersistencePending`). A lookup that fails is null: a post that cannot tell
   * lands where it always did, never lost.
   */
  async function answering(conversationId, userId) {
    try {
      const job = await getJob(conversationId);
      if (job == null || job.metadata?.userId !== userId) {
        held.delete(conversationId);
        return null;
      }
      const responseMessageId = job.metadata?.responseMessageId;
      const key = `${job.createdAt ?? ''}:${typeof responseMessageId === 'string' ? responseMessageId : ''}`;
      const pending = job.metadata?.terminalPersistencePending === true;
      if (!pending && !ANSWERING.has(job.status)) {
        held.delete(conversationId);
        return null;
      }
      if (
        !pending &&
        typeof responseMessageId === 'string' &&
        responseMessageId !== '' &&
        (await isSaved(conversationId, userId, responseMessageId))
      ) {
        held.delete(conversationId);
        return null;
      }
      return key;
    } catch (error) {
      logger.warn(
        `[tenant/inbox] could not tell whether a turn is answering in ${conversationId}; not waiting`,
        error,
      );
      return null;
    }
  }

  /** The budget record of the turn `key` in the conversation, started by the first post that waits on it. */
  function budgetOf(conversationId, key) {
    const current = held.get(conversationId);
    if (current?.key === key) {
      return current;
    }
    const fresh = { key, since: now(), spent: false };
    held.set(conversationId, fresh);
    return fresh;
  }

  /**
   * Resolves once no turn of the person is answering in the conversation, or once the turn that
   * holds has used `maxWaitMs`. After the settle margin the turn is looked at again: a follow-up
   * sent in that window starts a new turn, and a post written now would be a sibling of its answer.
   */
  async function untilAnswered(conversationId, userId) {
    for (;;) {
      let waited = false;
      for (;;) {
        const key = await answering(conversationId, userId);
        if (key === null) {
          break;
        }
        const budget = budgetOf(conversationId, key);
        if (budget.spent) {
          return;
        }
        if (now() - budget.since >= timing.maxWaitMs) {
          budget.spent = true;
          logger.warn(
            `[tenant/inbox] a turn in ${conversationId} did not answer within ${timing.maxWaitMs}ms; posting under the leaf it has`,
          );
          return;
        }
        waited = true;
        await sleep(timing.pollMs);
      }
      if (!waited) {
        return;
      }
      await sleep(timing.settleMs);
    }
  }

  /**
   * Runs `task` after every earlier post of the conversation has finished, whether they succeeded
   * or not. The returned promise settles with the task's own result.
   */
  function inOrder(conversationId, task) {
    /** A stored tail never rejects, so `task` always runs after the one before it settled. */
    const result = (queues.get(conversationId) ?? Promise.resolve()).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(conversationId, tail);
    void tail.then(() => {
      if (queues.get(conversationId) === tail) {
        queues.delete(conversationId);
      }
    });
    return result;
  }

  return {
    /** A post made now would have to wait: an earlier post is still in line, or a turn is answering. */
    async mustWait(conversationId, userId) {
      if (queues.has(conversationId)) {
        return true;
      }
      const key = await answering(conversationId, userId);
      const current = held.get(conversationId);
      return key !== null && !(current?.key === key && current.spent);
    },
    /** Runs `task` in its place in the conversation's line, after the running turn has answered. */
    deliver(conversationId, userId, task) {
      return inOrder(conversationId, async () => {
        await untilAnswered(conversationId, userId);
        return task();
      });
    },
  };
}

/**
 * The thread's current leaf, which is what the client renders as the active branch. Appending
 * to anything else would create a sibling branch and the message would be one arrow away
 * instead of on screen.
 */
function leafOf(messages) {
  if (!messages?.length) {
    return null;
  }
  const byId = new Map(messages.map((m) => [m.messageId, m]));
  const leaves = messages.filter(
    (m) => !messages.some((other) => other.parentMessageId === m.messageId),
  );
  const pool = leaves.length ? leaves : messages;
  return pool.reduce((newest, m) => {
    const a = new Date(m.createdAt ?? 0).getTime();
    const b = new Date(newest?.createdAt ?? 0).getTime();
    return a > b ? m : newest;
  }, byId.get(pool[0].messageId));
}

module.exports = { createInboxOrder, leafOf, TIMING };
