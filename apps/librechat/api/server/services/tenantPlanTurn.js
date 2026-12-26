/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/planning.md in the Vera repo.
 *
 * The turn a plan goes on with when the person has answered. The planning service (`src/services/planning`) claims a
 * round, writes down what the voice is told and asks here, as often as it likes, where that round stands. The first ask
 * admits one `continue` delivery of the agent trigger service (`services/Agents/triggers.js`), which keeps it in the
 * database: a restart between the answer and the turn loses nothing. Everything the delivery is made of comes from the
 * round, so asking again names the same delivery.
 *
 * Which message the turn follows is decided when the delivery runs, not when it is made (`createPlanTurnResolver`):
 * while the chat is answering something else the delivery waits, without using up its attempts, and then follows that
 * answer. A round whose note is already in the chat is never run again.
 *
 * A plan never leaves its project: a chat moved to another one gets no turn. The same route takes a waiting delivery back
 * (`cancel`, a dropped plan) and says whether a plan's chat is still there (`probe`).
 */
const { randomUUID } = require('node:crypto');

/** Mirrors `PLAN_HEADER` of `src/services/planning/plan.mjs` and `planResumed.ts`: change all three together. */
const PLAN_HEADER =
  'Your plan goes on: the person answered. Carry on from what is below, without asking again what is answered.';
const SOURCE = 'vera-plan';
const MAX_INPUT = 20_000;
const USER = /^[0-9a-f]{24}$/;
const CONVERSATION = /^[A-Za-z0-9_-]{1,64}$/;
const PLAN = /^plan-[0-9a-f]{16}$/;
/** What a failed turn's words say when there was no allowance left for it. */
const ALLOWANCE =
  /token_balance|balance|rate.?limit|usage.?limit|quota|insufficient|\b429\b|credit/i;

/** The host's request, or the reason it is refused. */
function parseTurn(body) {
  const { userId, conversationId, plan, round, since, input, cancel, probe, project } = body ?? {};
  if (
    !USER.test(userId ?? '') ||
    !CONVERSATION.test(conversationId ?? '') ||
    !PLAN.test(plan ?? '')
  ) {
    return { error: 'userId, conversationId and plan are required' };
  }
  if (probe === true) {
    return typeof project === 'string' && project !== ''
      ? { userId, conversationId, plan, project, probe }
      : { error: 'project is required' };
  }
  if (!Number.isInteger(round) || round < 1 || !Number.isSafeInteger(since) || since < 0) {
    return { error: 'round and since are required' };
  }
  if (typeof input !== 'string' || input.length > MAX_INPUT || roundOf(input)?.plan !== plan) {
    return { error: 'input is not this plan’s turn' };
  }
  return { userId, conversationId, plan, round, since, input, ...(cancel === true && { cancel }) };
}

/** `{ plan, round, project }` of a turn's input, or null. */
function roundOf(text) {
  if (typeof text !== 'string' || !text.startsWith(`${PLAN_HEADER}\n`)) {
    return null;
  }
  const rest = text.slice(PLAN_HEADER.length + 1);
  const end = rest.indexOf('\n');
  try {
    const payload = JSON.parse(end < 0 ? rest : rest.slice(0, end));
    return payload?.kind === 'plan_resumed'
      ? { plan: payload.plan, round: payload.round, project: payload.project }
      : null;
  } catch {
    return null;
  }
}

const movedFrom = (convo, project) => String(convo.chatProjectId ?? '') !== String(project ?? '');

/** The note of one round in a conversation, if its turn has started. */
function noteOf(messages, plan, round) {
  return messages.find((message) => {
    if (!message.isCreatedByUser) {
      return false;
    }
    const found = roundOf(message.text);
    return found?.plan === plan && found.round === round;
  });
}

const isActive = (job) =>
  job?.status === 'running' ||
  job?.status === 'requires_action' ||
  job?.metadata?.terminalPersistencePending === true;

const reasonOf = (text) => (ALLOWANCE.test(String(text ?? '')) ? 'allowance' : 'error');

const FIELDS = 'messageId parentMessageId createdAt isCreatedByUser text error unfinished';

/** The delivery of a round: everything in it comes from the round, so asking again names the same one. */
async function envelopeOf({ userId, conversationId, plan, round, since, input }, agentId, deps) {
  const user = await deps.getUser(userId);
  const eventId = `${plan}-${round}`;
  return deps.createEnvelope({
    mode: 'continue',
    requestId: randomUUID(),
    deliveryId: eventId,
    receivedAt: Date.now(),
    principal: {
      id: userId,
      ...(user?.role != null && { role: user.role }),
      ...(user?.tenantId != null && { tenantId: user.tenantId }),
    },
    /* The parent is a placeholder: the resolver below names the leaf of the moment the turn starts. */
    target: { agentId, conversationId, parentMessageId: eventId },
    event: {
      id: eventId,
      type: 'plan.answered',
      occurredAt: since,
      source: { id: SOURCE, type: 'internal' },
    },
    input,
  });
}

/**
 * Where a round's turn stands, admitting it first when it never was. `deps` are the head's own reads and the trigger
 * service: `getConvo`, `getMessages`, `getUser`, `getJob`, `createEnvelope`, `keyOf`, `getDelivery`, `enqueue`, `retire`.
 *
 * @returns {Promise<{ state: 'queued' | 'running' | 'done' | 'failed', reason?: string, admitted?: boolean }>}
 */
async function planTurn(request, deps) {
  const { userId, conversationId, plan, round, input } = request;
  const convo = await deps.getConvo(userId, conversationId);
  if (request.cancel) {
    /* A chat that is gone, or has no voice, never starts the turn anyway. */
    if (convo?.agent_id) {
      await deps.retire(deps.keyOf(await envelopeOf(request, convo.agent_id, deps)));
    }
    return { state: 'done' };
  }
  if (!convo) {
    return { state: 'failed', reason: 'gone' };
  }
  if (request.probe) {
    return movedFrom(convo, request.project)
      ? { state: 'failed', reason: 'moved' }
      : { state: 'done' };
  }
  if (typeof convo.agent_id !== 'string' || convo.agent_id === '') {
    return { state: 'failed', reason: 'error' };
  }
  const messages = (await deps.getMessages({ conversationId, user: userId }, FIELDS)) ?? [];
  const job = await deps.getJob(conversationId);
  const active = isActive(job);
  const note = noteOf(messages, plan, round);
  if (note) {
    const reply = messages.find(
      (message) => message.parentMessageId === note.messageId && !message.isCreatedByUser,
    );
    if (reply?.error) {
      return { state: 'failed', reason: reasonOf(reply.text) };
    }
    if (reply && !reply.unfinished) {
      return { state: 'done' };
    }
    /* Started and neither answered nor running: it was cut off, as by a restart in the middle of it. */
    return active ? { state: 'running' } : { state: 'failed', reason: 'error' };
  }

  if (movedFrom(convo, roundOf(input).project)) {
    return { state: 'failed', reason: 'moved' };
  }

  const envelope = await envelopeOf(request, convo.agent_id, deps);
  const delivery = await deps.getDelivery(deps.keyOf(envelope));
  if (delivery == null) {
    await deps.enqueue(envelope, { orderingKey: conversationId });
    return { state: 'queued', admitted: true };
  }
  if (delivery.status === 'dead' || delivery.status === 'capability_dead') {
    const status = delivery.lastError?.status;
    return {
      state: 'failed',
      reason: status === 404 ? 'gone' : reasonOf(delivery.lastError?.message),
    };
  }
  if (delivery.status === 'succeeded') {
    /* Admitted: its note is saved as the turn starts. No note and nothing running is a turn that never got there. */
    return active ? { state: 'running' } : { state: 'failed', reason: 'error' };
  }
  return { state: 'queued' };
}

/**
 * The trigger service's `prepareContinue` for a plan's delivery: waits for a chat that is answering, follows its newest
 * message and never runs a round twice. `deps`: `getJob`, `getConvo`, `getMessages`, `leafOf`, `ExecutionError`.
 */
function createPlanTurnResolver(deps) {
  const refuse = (message, options) =>
    new deps.ExecutionError(message, { mode: 'continue', certainty: 'definite', ...options });
  return async (envelope, context) => {
    const { conversationId } = envelope.target;
    const job = await deps.getJob(conversationId);
    if (isActive(job) && job.metadata?.idempotencyClientRequestId !== context.idempotencyKey) {
      throw refuse('the chat is answering something else', {
        code: 'PARENT_NOT_READY',
        status: 409,
        retryable: true,
        retryAfter: '5',
        deferWithoutAttempt: true,
      });
    }
    const userId = envelope.principal.userId;
    const gone = () =>
      refuse('the conversation of the plan is gone', {
        code: 'PARENT_NOT_FOUND',
        status: 404,
        retryable: false,
      });
    const convo = await deps.getConvo(userId, conversationId);
    if (!convo) {
      throw gone();
    }
    const messages = (await deps.getMessages({ conversationId, user: userId }, FIELDS)) ?? [];
    const asked = roundOf(envelope.input);
    if (asked && noteOf(messages, asked.plan, asked.round)) {
      return { status: 'settled' };
    }
    if (asked && movedFrom(convo, asked.project)) {
      throw refuse('the chat of the plan moved to another project', {
        code: 'PARENT_NOT_FOUND',
        status: 409,
        retryable: false,
      });
    }
    const leaf = deps.leafOf(messages);
    if (leaf == null) {
      throw gone();
    }
    return { status: 'ready', input: envelope.input, parentMessageId: leaf.messageId };
  };
}

module.exports = {
  PLAN_HEADER,
  PLAN_SOURCE: SOURCE,
  parseTurn,
  roundOf,
  planTurn,
  createPlanTurnResolver,
};
