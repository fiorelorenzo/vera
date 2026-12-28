/**
 * TENANT-ONLY. A reply that ended is told to the person who is not looking (LOR-1861): the chat's title and the first line of the
 * answer, or that it stopped on an error. The head says what happened, the escalation service words it and decides who is pushed
 * (`chat-reply-route.mjs`: the presence routing, one notification per chat). The open pages are told too, so the one showing that
 * chat reports it seen and the notification is taken down or never sent. Best effort: nothing here holds or fails a run.
 *
 * A turn that paused on a question has its own push (`chatPauseNotify.js`), and the callers leave out a stopped turn and a
 * scheduled run.
 */
const { randomUUID } = require('node:crypto');
const { logger } = require('@librechat/data-schemas');
const {
  personLanguage,
  isTemporaryTurn,
  isTemporaryRecord,
  resolveScheduledTurnOutcome,
} = require('@librechat/api');
const { reportReplyEnded } = require('~/server/services/TenantEscalationClient');
const { bus } = require('~/server/services/tenantEvents');
const db = require('~/models');

/** The service reads a first line of the answer, not the answer: what of each part travels. */
const MAX_PART_CHARS = 500;
const MAX_PARTS = 50;
/** The title a chat has before it is named. */
const UNNAMED = 'New Chat';

/** The answer's text and tool steps, which is all the first line is read from. */
const partsOf = (content, text) => {
  if (!Array.isArray(content)) {
    return typeof text === 'string' && text
      ? [{ type: 'text', text: text.slice(0, MAX_PART_CHARS) }]
      : [];
  }
  return content
    .filter((part) => part?.type === 'text' || part?.type === 'tool_call')
    .slice(-MAX_PARTS)
    .map((part) => {
      if (part.type === 'tool_call') {
        return { type: 'tool_call', tool_call: { name: part.tool_call?.name } };
      }
      const value = typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
      return { type: 'text', text: value.slice(0, MAX_PART_CHARS) };
    });
};

/**
 * @param {object} turn
 * @param {ServerRequest} turn.req The turn's request: the person, their language.
 * @param {string} turn.conversationId
 * @param {Array<object>} [turn.content] The answer's content parts.
 * @param {string} [turn.text] The answer, when it has no parts.
 * @param {boolean} [turn.failed] The turn threw; one that ended on a persisted error is read from `content`.
 * @param {Promise<unknown>} [turn.titled] Settles once a first turn's title is saved.
 * @param {number} [turn.startedAt] When the turn's job was created.
 */
async function notifyReplyEnded({
  req,
  conversationId,
  content,
  text,
  failed = false,
  titled,
  startedAt,
}) {
  const user = req?.user;
  /** A head with no key to the service has none to push through; a child conversation of an event is no chat of the person's,
   *  and neither is the trial of an agent, whose answer is read where it is asked. */
  if (
    req?.ownTrial != null ||
    !process.env.BROWSER_GATE_KEY ||
    !user?.id ||
    !conversationId ||
    req._agentEventBindingParentConversationId != null
  ) {
    return;
  }
  try {
    const broken = failed || resolveScheduledTurnOutcome({ content }).status === 'error';
    const language = personLanguage(req.headers);
    await titled;
    const convo = await db.getConvo(user.id, conversationId);
    if (!convo) {
      return;
    }
    /** A temporary chat's words, and a title made from them, never leave the head. */
    const temporary = isTemporaryRecord(convo) || isTemporaryTurn(req);
    const title = temporary || convo.title === UNNAMED ? null : convo.title;
    await reportReplyEnded(user, {
      conversationId,
      title,
      failed: broken,
      ...(temporary ? { temporary } : {}),
      ...(broken ? {} : { startedAt, ...(temporary ? {} : { parts: partsOf(content, text) }) }),
      language,
    });
    bus.emit('reply', { id: randomUUID(), at: Date.now(), userId: user.id, conversationId });
  } catch (error) {
    logger.warn(`[tenantReplyNotify] Could not report the reply of ${conversationId}`, error);
  }
}

module.exports = { notifyReplyEnded };
