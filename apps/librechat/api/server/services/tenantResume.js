/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Starts a conversation's next turn by itself when the person hands a browser back (LOR-1154). The assistant does not exist
 * between turns, so before this the chat was told "write here to pick it up" and waited for the person to type that they were
 * done. Now the host (the handoff's own poller, `packages/escalation/handoff.mjs`) asks the head, over the inbox's loopback
 * channel and its sender token, to resume the conversation the handoff belongs to, and the head admits one `continue` delivery
 * of the agent trigger service (`services/Agents/triggers.js`) under the thread's leaf, as that conversation's own person.
 *
 * The turn's input is a system note, not words in the person's name: one English line the model reads, then one JSON line the
 * client parses to draw it as a system line ("You handed the Main browser back"), the way upstream draws a subagent wake-up
 * (`client/src/components/Chat/Messages/Content/Parts/browserReturned.ts` mirrors {@link RETURNED_HEADER}).
 *
 *   - A handoff the assistant asked for resumes whenever the person answered it.
 *   - A take-control the person started from the panel resumes only when that conversation's latest turn used the same
 *     browser (its mount): taking control of a browser the conversation never touched is the person's own business.
 */
const { randomUUID } = require('node:crypto');
const { Constants } = require('librechat-data-provider');

/** Mirrored by the client's parser: change both together. */
const RETURNED_HEADER =
  'The person handed a browser back to you. Take a new snapshot before you act on it, then carry on with the task.';

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const HANDOFF_ID = /^[A-Za-z0-9._-]{1,80}$/;
const REQUESTERS = new Set(['assistant', 'person']);

/** The turn's input: the line the model reads and the payload the client draws. */
function returnedInput({ label, profile, answer }) {
  const payload = { kind: 'browser_returned', browser: label, profile };
  if (answer) {
    payload.answer = answer;
  }
  return `${RETURNED_HEADER}\n${JSON.stringify(payload)}`;
}

const text = (value, max) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : null;

/** What the host asked for, or the reason it is refused. */
function parseResume(body) {
  const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : '';
  if (!CONVERSATION_ID.test(conversationId)) {
    return { error: 'conversationId is malformed' };
  }
  if (body?.kind !== 'handoff') {
    return { error: 'kind must be handoff' };
  }
  const requestedBy = body?.requestedBy;
  if (!REQUESTERS.has(requestedBy)) {
    return { error: 'requestedBy must be assistant or person' };
  }
  const profile = typeof body?.profile === 'string' ? body.profile : '';
  const handoffId = typeof body?.handoffId === 'string' ? body.handoffId : '';
  if (!NAME.test(profile) || !HANDOFF_ID.test(handoffId)) {
    return { error: 'profile and handoffId are required' };
  }
  const mount = typeof body?.mount === 'string' && NAME.test(body.mount) ? body.mount : null;
  if (requestedBy === 'person' && mount == null) {
    return { error: 'a take-control resume names the browser mount' };
  }
  return {
    conversationId,
    requestedBy,
    profile,
    handoffId,
    mount,
    label: text(body?.label, 80) ?? profile,
    answer: text(body?.answer, 200),
    /** The host's own line for when the resume, held behind a running turn, does not start after all. */
    fallback: text(body?.fallback, 600),
  };
}

/** Whether a message part is a call to a tool of `mount` (`<tool>_mcp_<server>`). */
function callsMount(part, mount) {
  const name = part?.type === 'tool_call' ? part.tool_call?.name : null;
  return typeof name === 'string' && name.endsWith(`${Constants.mcp_delimiter}${mount}`);
}

/**
 * Whether the conversation's latest turn (the assistant's messages after the person's last one, on the branch that ends at
 * `leaf`) called a tool of `mount`.
 */
function latestTurnUsed(messages, leaf, mount) {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  let current = leaf;
  while (current != null && current.isCreatedByUser !== true) {
    if ((current.content ?? []).some((part) => callsMount(part, mount))) {
      return true;
    }
    current = current.parentMessageId == null ? null : byId.get(current.parentMessageId);
  }
  return false;
}

/**
 * Admits the conversation's next turn. `deps` are the head's own reads and the trigger service, injected so the rules can be
 * tested without Mongo: `getConvo`, `getMessages`, `leafOf`, `getUser`, `enqueue`, `createEnvelope`.
 *
 * @returns {Promise<{ resumed: true } | { resumed: false, reason: string, status: number }>}
 */
async function resumeConversation(userId, request, deps) {
  const convo = await deps.getConvo(userId, request.conversationId);
  if (!convo) {
    return { resumed: false, reason: 'no such conversation', status: 404 };
  }
  if (typeof convo.agent_id !== 'string' || convo.agent_id === '') {
    return { resumed: false, reason: 'the conversation has no agent', status: 409 };
  }
  /** Only a take-control needs the messages' content (which tools the latest turn called): a long thread is not read for nothing. */
  const fields = `messageId parentMessageId createdAt isCreatedByUser${request.requestedBy === 'person' ? ' content' : ''}`;
  const messages =
    (await deps.getMessages({ conversationId: request.conversationId, user: userId }, fields)) ??
    [];
  const leaf = deps.leafOf(messages);
  if (leaf == null) {
    return { resumed: false, reason: 'the conversation is empty', status: 409 };
  }
  if (request.requestedBy === 'person' && !latestTurnUsed(messages, leaf, request.mount)) {
    return { resumed: false, reason: 'the latest turn did not use this browser', status: 200 };
  }
  const user = await deps.getUser(userId);
  const eventId = `handoff-${request.handoffId}`;
  await deps.enqueue(
    deps.createEnvelope({
      mode: 'continue',
      requestId: randomUUID(),
      deliveryId: eventId,
      receivedAt: Date.now(),
      principal: {
        id: userId,
        ...(user?.role != null && { role: user.role }),
        ...(user?.tenantId != null && { tenantId: user.tenantId }),
      },
      target: {
        agentId: convo.agent_id,
        conversationId: request.conversationId,
        parentMessageId: leaf.messageId,
      },
      event: {
        id: eventId,
        type: 'browser.handoff.returned',
        occurredAt: Date.now(),
        source: { id: 'handoff', type: 'tenant' },
      },
      input: returnedInput(request),
    }),
    { orderingKey: request.conversationId },
  );
  return { resumed: true };
}

module.exports = {
  RETURNED_HEADER,
  returnedInput,
  parseResume,
  latestTurnUsed,
  resumeConversation,
};
