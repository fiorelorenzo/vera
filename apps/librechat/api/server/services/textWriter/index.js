/**
 * TENANT-ONLY. Never goes upstream: see docs/head/approvals.md, "Text in your name".
 *
 * The head's half of the text writer: which model writes for a person (`TENANT_WRITER`, `{ model, ranked }`, rendered from
 * `models.services.writing` and the listed models, strongest first), the one call to it, and the conversation it is told of.
 * The pure part (which arguments are text, what the person has read, the request) is `packages/api/src/agents/writer`.
 */
const { logger } = require('@librechat/data-schemas');
const { createTextWriter } = require('@librechat/api');
const { resolveRef, refOfAgent, mayPick } = require('~/server/services/tenantModel');
const { fetchChoices } = require('~/server/services/tenantChoices');
const { planServes } = require('~/server/services/tenantDelegatedModel');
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

/** `TENANT_WRITER`, or null when the tenant names no writing model. */
function writerSetting() {
  try {
    const parsed = JSON.parse(process.env.TENANT_WRITER || 'null');
    return typeof parsed?.model === 'string' && parsed.model !== ''
      ? { model: parsed.model, ranked: Array.isArray(parsed.ranked) ? parsed.ranked : [] }
      : null;
  } catch {
    return null;
  }
}

/** The reference of the model an agent runs on; `endpoint` outlives `provider`, which a run overwrites with the wire protocol. */
const refOfRun = (agent) =>
  refOfAgent({
    provider: agent?.endpoint ?? agent?.provider,
    model: agent?.model_parameters?.model ?? agent?.model,
  });

/**
 * The model that writes for a call of `caller`, or null where the caller's own text stands. The writing model of the installation,
 * else the strongest one after it among the providers of their own chat (the person's words never go to another one on a
 * fallback), as far as this person may use it: a model their grants hold, or the voice's own, which needs no grant. A caller
 * already on the best of those wrote its own text.
 * @param {{ user: object, voice?: object, caller?: object, setting: { model: string, ranked: string[] } }} params
 */
async function writingTarget({ user, voice, caller, setting }) {
  const running = refOfRun(caller ?? voice);
  /** What the voice itself runs on, a conversation's or a project's choice aside. */
  const origin = voice?.modelOverrideOrigin;
  const own = origin == null ? refOfRun(voice) : refOfAgent(origin);
  let groups;
  const chat = resolveRef(refOfRun(voice))?.providerId;
  const fallbacks = setting.ranked.filter((ref) => resolveRef(ref)?.providerId === chat);
  for (const ref of new Set([setting.model, ...fallbacks])) {
    if (ref === running) {
      return null;
    }
    const target = resolveRef(ref);
    if (target == null) {
      continue;
    }
    if (ref !== own) {
      groups ??= (await fetchChoices(user)) ?? [];
      if (!(await mayPick(user, ref, groups))) {
        continue;
      }
    }
    if (target.providerKind === 'subscription' && !(await planServes(user, target))) {
      continue;
    }
    return ref;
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
  const setting = writerSetting();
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

module.exports = { textWriterFor, writingTarget, writerSetting, branchOf };
