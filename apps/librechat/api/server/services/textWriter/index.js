/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/approvals.md, "Text in your name".
 *
 * The head's half of the text writer: which model writes for a person (the `writing` job, on where `TENANT_WRITER` names its model),
 * the one call to it, and the conversation it is told of.
 * The pure part (which arguments are text, what the person has read, the request) is `packages/api/src/agents/writer`.
 */
const { logger } = require('@librechat/data-schemas');
const { createTextWriter } = require('@librechat/api');
const { jobModel, jobNamed, refOfRun } = require('~/server/services/tenantJobModel');
const db = require('~/models');

/**
 * The messages of the branch the turn is on, oldest first: from the first of `leaves` that is stored, up its parents. A branch the
 * person abandoned (a regenerated answer, an edited message) holds nothing they are reading now.
 */
function branchOf(messages, leaves) {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const branch = [];
  let id = leaves.find((leaf) => byId.has(leaf));
  while (byId.has(id)) {
    const message = byId.get(id);
    byId.delete(id);
    branch.push(message);
    id = message.parentMessageId;
  }
  return branch.reverse();
}

/** The model call, required when a text is first written and not at load: it reaches the Config service. */
const completeForPerson = (...args) =>
  require('~/server/services/quickPrompts/model').completeForPerson(...args);

/**
 * The model that writes for a call of `caller`, or null where the caller's own text stands: the `writing` job's model for this
 * person, unless it is the one the caller already runs on.
 * @param {{ user: object, voice?: object, caller?: object }} params
 */
async function writingTarget({ user, voice, caller }) {
  const ref = await jobModel(user, 'writing', { voice, caller });
  return ref === refOfRun(caller ?? voice) ? null : ref;
}

/**
 * The writer of one turn's run, or null when the tenant names no writing model.
 * @param {object} params
 * @param {object} params.user the verified session's user
 * @param {object} params.voice the initialized agent of the turn
 * @param {string} params.conversationId
 * @param {string} params.messageId the answer's
 * @param {string[]} params.leaves the message the answer replies to, then that one's parent, in case it is not stored yet
 * @param {string} [params.projectId]
 * @param {() => object[]} params.turn the messages of this turn that are not stored yet
 * @param {(spent: { model: string, endpoint: string, provider?: string, usage: object }) => unknown} params.onUsage
 * @param {Record<string, object>} [params.written] what the pause carried over
 * @param {string[]} [params.settled] the calls the person was asked about before the pause
 */
function textWriterFor({
  user,
  voice,
  conversationId,
  messageId,
  leaves,
  projectId,
  turn,
  onUsage,
  written,
  settled,
  complete = completeForPerson,
}) {
  if (!jobNamed('TENANT_WRITER') || user == null) {
    return null;
  }
  return createTextWriter({
    written,
    settled,
    target: (caller) => writingTarget({ user, voice, caller }),
    history: async () => {
      const stored = await db
        .getMessages(
          { conversationId, user: user.id },
          'messageId parentMessageId isCreatedByUser text content',
        )
        .catch((error) => {
          logger.warn(`[textWriter] the conversation could not be read: ${error?.message}`);
          return [];
        });
      return [...branchOf(stored ?? [], leaves), ...turn()];
    },
    complete: async (request) => {
      const answer = await complete(
        {
          ...request,
          context: 'writing',
          ledger: { conversationId, messageId, agentId: voice?.id, projectId },
        },
        user,
      );
      await onUsage?.(answer);
      return answer.text;
    },
  });
}

module.exports = { textWriterFor, writingTarget, branchOf };
