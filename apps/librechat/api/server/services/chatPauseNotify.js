/**
 * TENANT-ONLY. Every question a chat pauses on reaches the person's phone (LOR-1612): a tool
 * approval, a subagent's included, and a question the voice asked. The escalation service pushes,
 * once per pause and not for a browser call it already pushed; answering takes the push down.
 * A model's question is also kept there as a record with its schema and its answer (LOR-1550).
 * Best effort: nothing here holds or fails a run.
 */
const { logger } = require('@librechat/data-schemas');
const { announcePause, closePausePush } = require('~/server/services/TenantEscalationClient');

/** The service reads no longer a report: a pause over more calls is pushed by its first ones. */
const MAX_CALLS = 20;

const MAX_QUESTION_CHARS = 500;
const MAX_ANSWER_CHARS = 16000;

/** What the model asked as a form schema (MCP elicitation), one string per question: the record the service keeps of it. */
const schemaOfAsk = (payload) => {
  const questions = payload.questions ?? [{ ...payload.question, id: 'answer' }];
  return {
    type: 'object',
    properties: Object.fromEntries(
      questions.map((item) => [
        item.id,
        {
          type: 'string',
          title: String(item.question ?? '').slice(0, MAX_QUESTION_CHARS),
          maxLength: MAX_ANSWER_CHARS,
        },
      ]),
    ),
  };
};

/** What the service is told of a question beside its push, or nothing: a record that cannot be written stops no answer. */
const recordOf = (payload, resumeValue) => {
  if (payload?.type !== 'ask_user_question' || payload.question == null) {
    return {};
  }
  if (resumeValue === undefined) {
    return { requestedSchema: schemaOfAsk(payload) };
  }
  const content = resumeValue?.answers ?? { answer: resumeValue?.answer };
  return { answer: { action: 'accept', content } };
};

/** The calls a pause waits on; a question with no call of its own goes by its action. */
const waitingCalls = (pendingAction) => {
  const { payload, actionId } = pendingAction;
  if (payload?.type === 'tool_approval') {
    return (payload.action_requests ?? [])
      .slice(0, MAX_CALLS)
      .map((request) => request.tool_call_id);
  }
  return [payload?.tool_call_id ?? actionId];
};

async function report(send, user, conversationId, pendingAction, resumeValue, language) {
  /** A head with no key to the service has none to push through. */
  if (!process.env.BROWSER_GATE_KEY || !user || !pendingAction) {
    return;
  }
  try {
    await send(user, {
      conversationId,
      actionId: pendingAction.actionId,
      toolUseIds: waitingCalls(pendingAction),
      kind: pendingAction.payload?.type === 'tool_approval' ? 'approval' : 'question',
      /** The push is written in it; without one the service writes in the installation's. */
      language,
      ...recordOf(pendingAction.payload, resumeValue),
    });
  } catch (error) {
    logger.warn(`[chatPauseNotify] Could not report the pause of ${conversationId}`, error);
  }
}

const notifyPauseAsked = ({ user, conversationId, pendingAction, language }) =>
  report(announcePause, user, conversationId, pendingAction, undefined, language);

const notifyPauseAnswered = ({ user, conversationId, pendingAction, resumeValue = null }) =>
  report(closePausePush, user, conversationId, pendingAction, resumeValue);

module.exports = { notifyPauseAsked, notifyPauseAnswered };
