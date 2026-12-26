/**
 * TENANT-ONLY. Every question a chat pauses on reaches the person's phone (LOR-1612): a tool
 * approval, a subagent's included, and a question the voice asked. The escalation service pushes,
 * once per pause and not for a browser call it already pushed; answering takes the push down.
 * The push names the chat and what is asked; of a temporary chat it names neither.
 * A model's question is also kept there as a record with its schema and its answer (LOR-1550).
 * Best effort: nothing here holds or fails a run.
 */
const { logger } = require('@librechat/data-schemas');
const { isTemporaryRecord, isTemporaryTurn } = require('@librechat/api');
const { announcePause, closePausePush } = require('~/server/services/TenantEscalationClient');
const db = require('~/models');

/** The service reads no longer a report: a pause over more calls is pushed by its first ones. */
const MAX_CALLS = 20;

const MAX_QUESTION_CHARS = 500;
/** The title a chat has before it is named. */
const UNNAMED = 'New Chat';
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

/** Who a message is going to, on which channel: what its card shows first. */
const messageOf = ({ message, arguments: held }) => {
  let args = held;
  if (typeof held === 'string') {
    try {
      args = JSON.parse(held);
    } catch {
      args = {};
    }
  }
  const to = message.fields.to
    .flatMap((field) => args?.[field] ?? [])
    .filter((each) => typeof each === 'string' && each !== '')
    .map((each) => message.names?.[each] ?? each);
  return to.length > 0 ? `${message.label}: ${to.join(', ')}` : message.label;
};

/** What an approval is of: the sentence the person is asked with, a message's recipient, else the tool by its name. */
const approvalOf = (pendingAction) => {
  const [first] = pendingAction.payload.action_requests ?? [];
  const asked = pendingAction.questions?.[first?.tool_call_id]?.ask;
  if (asked) {
    return asked;
  }
  if (first?.message) {
    return messageOf(first);
  }
  const [tool, server] = (first?.name ?? '').split('_mcp_');
  return `${tool.replaceAll('_', ' ')}${server ? ` (${server})` : ''}`;
};

/** What the push says of a pause: the chat's title and what is asked, or that the chat is temporary. */
const wordsOf = async ({ user, conversationId, pendingAction, req }) => {
  let convo;
  try {
    convo = await db.getConvo(user.id, conversationId);
  } catch (error) {
    /** Not known to be kept: the pause is still pushed, with no words of the chat. */
    logger.warn(`[chatPauseNotify] no chat title for ${conversationId}: ${error.message}`);
    return { temporary: true };
  }
  if ((convo != null && isTemporaryRecord(convo)) || isTemporaryTurn(req)) {
    return { temporary: true };
  }
  const title = convo?.title === UNNAMED ? null : convo?.title;
  const { payload } = pendingAction;
  if (payload?.type === 'tool_approval') {
    return { title, what: approvalOf(pendingAction) };
  }
  const question = payload?.question?.question ?? payload?.questions?.[0]?.question;
  return { title, question: String(question ?? '').slice(0, MAX_QUESTION_CHARS) };
};

async function report(send, { user, conversationId, pendingAction, resumeValue, asked }) {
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
      language: asked?.language,
      ...(asked ? await wordsOf({ user, conversationId, pendingAction, ...asked }) : {}),
      ...recordOf(pendingAction.payload, resumeValue),
    });
  } catch (error) {
    logger.warn(`[chatPauseNotify] Could not report the pause of ${conversationId}`, error);
  }
}

const notifyPauseAsked = ({ user, conversationId, pendingAction, language, req }) =>
  report(announcePause, {
    user,
    conversationId,
    pendingAction,
    asked: { language, req },
  });

const notifyPauseAnswered = ({ user, conversationId, pendingAction, resumeValue = null }) =>
  report(closePausePush, { user, conversationId, pendingAction, resumeValue });

module.exports = { notifyPauseAsked, notifyPauseAnswered };
