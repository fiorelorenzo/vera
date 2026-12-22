/**
 * TENANT-ONLY. Never goes upstream: see docs/write-approval-gate.md, "A second read of payments and deletions".
 *
 * The head's half of the second read: which model reads (`TENANT_SECOND_READ`, rendered from `models.services.secondRead`), another
 * one than made the call, within the person's grants, and the one bounded call to it before the card is published. The pure part
 * (which calls pay or delete, the request, what the answer may say) is `packages/api/src/agents/hitl/secondRead.ts`.
 */
const { logger } = require('@librechat/data-schemas');
const { callsToRead, readSecond, cardLanguage } = require('@librechat/api');
const {
  candidatesFor,
  jobSetting,
  refOfRun,
  usableBy,
} = require('~/server/services/tenantJobModel');
const { branchOf } = require('~/server/services/textWriter');
const db = require('~/models');

/** The model call, required when a call is first re-read and not at load, as the card composer does. */
const completeForPerson = (...args) =>
  require('~/server/services/quickPrompts/model').completeForPerson(...args);

/**
 * The model that re-reads for this person: the job's own, else the strongest one of their chat's provider they may use, never a
 * model that made the call, which is the voice's or, for a call of a subagent or a helper, its own. Null where they may use no other.
 */
async function readerFor({ user, voice, caller, setting }) {
  const made = new Set([refOfRun(voice), refOfRun(caller ?? voice)]);
  const usable = usableBy(user, voice);
  for (const ref of candidatesFor(voice, setting)) {
    if (!made.has(ref) && (await usable(ref))) {
      return ref;
    }
  }
  return null;
}

/**
 * What a second model made of the payments and deletions of a pause, by tool call id, or undefined when there is nothing to say:
 * no model named for the job, no such call, or a reader that agrees. Never throws, and never holds the pause past its budget.
 * @param {object} params
 * @param {object} params.payload the interrupt's
 * @param {object} params.user the verified session's user
 * @param {object} params.voice the initialized agent of the turn
 * @param {object} [params.caller] the subagent that made the calls, where one did
 * @param {string} params.conversationId
 * @param {string} params.messageId the answer's
 * @param {string[]} params.leaves the message the answer replies to, then that one's parent
 * @param {string} [params.projectId]
 * @param {string} [params.acceptLanguage]
 * @param {(toolCallId: string) => string | undefined} params.guardClass the browser guard's class of a call it asked about
 * @param {() => object[]} params.turn the messages of this turn that are not stored yet
 * @param {(spent: object) => unknown} [params.onUsage]
 */
async function secondReadFor({
  payload,
  user,
  voice,
  caller,
  conversationId,
  messageId,
  leaves,
  projectId,
  acceptLanguage,
  guardClass,
  turn,
  onUsage,
  budgetMs,
  complete = completeForPerson,
}) {
  const setting = jobSetting('TENANT_SECOND_READ');
  if (setting == null || user == null) {
    return undefined;
  }
  const calls = callsToRead(payload, guardClass);
  if (calls.length === 0) {
    return undefined;
  }
  const started = Date.now();
  const read = await readSecond({
    calls,
    budgetMs,
    language: cardLanguage(acceptLanguage),
    messages: async () => {
      const stored = await db.getMessages(
        { conversationId, user: user.id },
        'messageId parentMessageId isCreatedByUser text content',
      );
      return [...branchOf(stored ?? [], leaves), ...turn()];
    },
    complete: async (request, signal) => {
      const model = await readerFor({ user, voice, caller, setting });
      if (model == null) {
        throw new Error('this person may use no other model to re-read with');
      }
      const answer = await complete(
        {
          ...request,
          model,
          context: 'second-read',
          quick: true,
          signal,
          ledger: { conversationId, messageId, agentId: voice?.id, projectId },
        },
        user,
      );
      await onUsage?.(answer);
      return answer.text;
    },
  });
  logger.info(
    `[secondRead] ${calls.length} call(s) before a card in ${Date.now() - started} ms, ${Object.keys(read).length} with a line`,
  );
  return Object.keys(read).length > 0 ? read : undefined;
}

module.exports = { secondReadFor, readerFor };
