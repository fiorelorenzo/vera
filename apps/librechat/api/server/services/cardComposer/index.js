/**
 * TENANT-ONLY. Never goes upstream: see docs/head/approvals.md ("Approval cards a model composes").
 *
 * The head's half of the approval card composer: what the tenant file says about it (`TENANT_CARD_COMPOSER`, `{ model }`,
 * written only where `models.services.cards` or the title model is set), the card drawn at once from the call alone (`waitingCardFor`),
 * and the one call that asks that model for its words (`finishCard`). The pure part (what the model is told, the schema it must answer
 * in, the facts band, the binding) is `packages/api/src/agents/hitl/card.ts`. A tenant with no model, a person whose plan model has no
 * account for them, a slow answer or an invalid one leave the card as code drew it, and the call waits either way.
 */
const { logger } = require('@librechat/data-schemas');
const {
  composeCardParts,
  fillCard,
  isCardEligible,
  toClientPendingAction,
  waitingCard,
} = require('@librechat/api');

/**
 * The model call, required when a card is first written and not at load: the quick prompts module reaches the Config service, whose
 * loading wires the models layer, and `AgentClient` requires this file at load (a spec that mocks `~/models` must not pay for it).
 */
const completeForPerson = (...args) =>
  require('~/server/services/quickPrompts/model').completeForPerson(...args);

/** Required at the call, like the model call: it reaches the same Config service. */
const modelForPerson = (...args) =>
  require('~/server/services/tenantJobModel').modelForPerson(...args);

/** The card model's reference, or null when the tenant sets none. Read per call (a spec flips the variable). */
function cardComposerModel() {
  const raw = process.env.TENANT_CARD_COMPOSER;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.model === 'string' && parsed.model !== '' ? parsed.model : null;
  } catch {
    return null;
  }
}

/** What the composer is given for a pause, or null when no card applies: no model, or a pause a card does not word. */
function composeInput({ payload, language }) {
  const model = cardComposerModel();
  if (model == null || !isCardEligible(payload)) {
    return null;
  }
  const [request] = payload.action_requests;
  const config = payload.review_configs.find(
    (entry) => entry.tool_call_id === request.tool_call_id,
  );
  return { request, allowedDecisions: config.allowed_decisions, language, model };
}

/**
 * The card of a paused call as code can draw it from the call alone, or null (today's card): the facts band and the plain yes and no,
 * with the binding of both. Built with no model call, so the pause is on screen with it at once; `finishCard` fills it in.
 * @returns {{ card: object, binding: object } | null}
 */
function waitingCardFor({ payload, language }) {
  const input = composeInput({ payload, language });
  return input == null ? null : waitingCard(input);
}

/**
 * Asks the composer model for the words of a card already on screen, then writes them into the stored pause and tells the clients.
 * Never throws and never waits longer than the card budget. An answer fills the title, the note and the labels (`fillCard`); a slow
 * model, an error or an invalid answer leaves the card as code drew it, plain yes and no, still one press. Either way the write is the resolve's own
 * compare-and-set: a decision that was pressed first wins, nothing is written and nobody is told, because the call is already running.
 * @param {{ streamId: string, pendingAction: object, payload: object, person: object, language?: string,
 *   chat?: { chat?: string | null, own?: string | null },
 *   approvals: { amendPending: Function }, emit: (pendingAction: object) => Promise<void>, expectedCreatedAt?: number,
 *   budgetMs?: number, complete?: Function }} input `chat` is the chat the pause is in (`modelForPerson`); `complete` is the model
 *   call, injectable for a spec.
 * @returns {Promise<boolean>} whether the clients were told of a change.
 */
async function finishCard({
  streamId,
  pendingAction,
  payload,
  person,
  language,
  chat,
  approvals,
  emit,
  expectedCreatedAt,
  budgetMs,
  complete = completeForPerson,
}) {
  try {
    const input = composeInput({ payload, language });
    const parts =
      input == null
        ? null
        : await composeCardParts(
            input,
            async (call, signal) => {
              const model = await modelForPerson(person, 'cards', call.model, chat);
              const { text } = await complete(
                { ...call, model, context: 'approval-card', signal },
                person,
              );
              return text;
            },
            budgetMs,
            (reason) =>
              logger.warn(
                `[approval-card] no words for ${input.request.name} (${reason}): the card stays plain`,
              ),
          );
    const cardId = pendingAction.card?.id;
    const amended = await approvals.amendPending(
      streamId,
      pendingAction.actionId,
      (current) => {
        if (current.card == null || current.cardBinding == null || current.card.id !== cardId) {
          return current;
        }
        if (parts == null) {
          /** No model wrote it: the footer that names one is not drawn. */
          return { ...current, card: { ...current.card, status: 'composed', model: '' } };
        }
        const filled = fillCard({ card: current.card, binding: current.cardBinding }, parts);
        return { ...current, card: filled.card, cardBinding: filled.binding };
      },
      expectedCreatedAt,
    );
    if (amended == null) {
      return false;
    }
    await emit(toClientPendingAction(amended));
    return true;
  } catch (error) {
    logger.warn(`[approval-card] composing failed: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = { cardComposerModel, waitingCardFor, finishCard };
