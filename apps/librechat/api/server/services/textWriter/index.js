/**
 * TENANT-ONLY. Never goes upstream: see docs/head/approvals.md, "Text in your name".
 *
 * The head's half of the text writer: which model writes for a person (`TENANT_WRITER`, `{ model, ranked }`, rendered from
 * `models.services.writing` and the listed models, strongest first), the one call to it, and the conversation it is told of.
 * The pure part (which arguments are text, what the person has read, the request) is `packages/api/src/agents/writer`.
 */
const { logger } = require('@librechat/data-schemas');
const { createTextWriter } = require('@librechat/api');
const {
  candidatesFor,
  jobSetting,
  refOfRun,
  usableBy,
} = require('~/server/services/tenantJobModel');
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

/** The model call, required when a text is first written and not at load, as the card composer does. */
const completeForPerson = (...args) =>
  require('~/server/services/quickPrompts/model').completeForPerson(...args);

/**
 * The model that writes for a call of `caller`, or null where the caller's own text stands. The writing model of the installation,
 * else the strongest one after it among the providers of their own chat (the person's words never go to another one on a
 * fallback), as far as this person may use it: a model their grants hold, or the voice's own, which needs no grant. A caller
 * already on the best of those wrote its own text.
 * @param {{ user: object, voice?: object, caller?: object, setting: { model: string, ranked: string[] } }} params
 */
async function writingTarget({ user, voice, caller, setting }) {
  const running = refOfRun(caller ?? voice);
  const usable = usableBy(user, voice);
  for (const ref of candidatesFor(voice, setting)) {
    if (ref === running) {
      return null;
    }
    if (await usable(ref)) {
      return ref;
    }
  }
  return null;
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
  const setting = jobSetting('TENANT_WRITER');
  if (setting == null || user == null) {
    return null;
  }
  return createTextWriter({
    written,
    settled,
    target: (caller) => writingTarget({ user, voice, caller, setting }),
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
