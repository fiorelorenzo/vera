/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The head's question cards: the questions that reach the owner through a push open the app on a
 * card, and the card reads and answers them here. Two kinds that no run's task panel answers:
 *
 *   password   a request the browser guard made (`request_secret`): the card shows the site and profile the escalation
 *              service pinned, takes one value and sends it here; it is handed to the service, which holds it for the
 *              guard's `fill_secret` exactly as before. The value is in the body of ONE route below and nowhere else:
 *              it is never logged (no handler here logs a body), never echoed, never put in a message, a run record or a push.
 *   gate       a worker's question that belongs to no run (or one the run's panel cannot answer): an option by position,
 *              or a line of text when it offered none.
 *
 *   GET  /api/tenant/asks                          the signed-in person's open questions
 *   GET  /api/tenant/asks/stream                   SSE: an `asks` event, with no body, each time a question is created or closed, so
 *                                                  an open head refetches the list at once; the list's own poll is only
 *                                                  the path after a reconnect
 *   POST /api/tenant/asks/:gateId/secret           { value }: the password typed in the card
 *   POST /api/tenant/asks/:gateId/cancel           the person declines a password request
 *   POST /api/tenant/asks/:gateId/answer           { action: 'accept', content, idempotencyKey }: a gate answered, checked by
 *                                                  the service against the gate's schema. `{ optionIndex | text }`, from a page
 *                                                  open since before that, is still taken. An answer to a question of Vera Code is
 *                                                  written to the approval ledger: who and when
 *
 * Every endpoint is behind the deployment's own session auth (`requireJwtAuth`: a bearer token a page on another site
 * cannot send, so a POST here is not forgeable cross-site) and every call to the escalation service carries the signed
 * identity of the signed-in session (`x-vera-identity`): a question belongs to the
 * person it was made for and a session that cannot be signed is a 401. The chat voice's model has no route here: it
 * holds neither the session nor the key.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { requireIdentity } = require('~/server/services/tenantIdentityGuard');
const {
  listAsks,
  openAsksStream,
  submitSecret,
  cancelSecret,
  answerAsk,
} = require('~/server/services/TenantEscalationClient');
const { relayStream } = require('~/server/services/tenantStreamRelay');
const { recordAnsweredQuestion } = require('~/server/services/approvalLedger');

const router = express.Router();

const GATE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,80}$/;
/** A password is 8 to 1024 characters; the service decides, this only refuses a body that cannot be one. */
const MAX_VALUE_CHARS = 4096;
const MAX_TEXT_CHARS = 2000;
const MAX_CONTENT_CHARS = 8000;

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const invalid = (res, reason) => res.status(400).json({ ok: false, code: 'invalid', reason });

/**
 * Passes the escalation service's own verdict through. A refusal is an answer; only an unreachable service is a 502.
 * `record` is given what the service says was answered, which is for the ledger and not for the page.
 */
async function relay(res, call, label, record) {
  let outcome;
  try {
    outcome = await call();
  } catch (error) {
    if (error?.unidentified) {
      return res
        .status(401)
        .json({ ok: false, code: 'unauthorized', reason: 'no signed identity' });
    }
    // The error only: never a request body, which can carry a password.
    logger.error(`[tenant/asks] ${label}: escalation unreachable (${error?.name})`);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', reason: 'escalation is unreachable' });
  }
  const status = outcome.status >= 400 || outcome.body?.ok ? outcome.status : 502;
  const { asked, ...body } = outcome.body ?? { ok: false, code: 'unreachable' };
  if (asked && record) {
    await record(asked);
  }
  return res.status(status).json(body);
}

router.get('/', requireJwtAuth, requireIdentity('escalation'), async (req, res) =>
  relay(res, () => listAsks(req.user), 'list'),
);

router.get(
  '/stream',
  requireJwtAuth,
  requireIdentity('escalation'),
  relayStream({
    what: 'the escalation service',
    label: '[tenant/asks]',
    open: (req, signal) => openAsksStream(req.user, signal),
  }),
);

router.post('/:gateId/secret', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { gateId } = req.params;
  const value = req.body?.value;
  if (!GATE_ID.test(gateId)) {
    return invalid(res, 'malformed gate id');
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VALUE_CHARS) {
    return invalid(res, 'a password is a string of 8 to 1024 characters');
  }
  return relay(res, () => submitSecret(req.user, { gateId, value }), 'secret');
});

router.post('/:gateId/cancel', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { gateId } = req.params;
  if (!GATE_ID.test(gateId)) {
    return invalid(res, 'malformed gate id');
  }
  return relay(res, () => cancelSecret(req.user, { gateId }), 'cancel');
});

router.post('/:gateId/answer', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { gateId } = req.params;
  const { optionIndex, text, action, content, idempotencyKey } = req.body ?? {};
  if (!GATE_ID.test(gateId)) {
    return invalid(res, 'malformed gate id');
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return invalid(res, 'idempotencyKey is required');
  }
  const hasOption = optionIndex !== undefined && optionIndex !== null;
  const hasText = text !== undefined && text !== null;
  const enveloped = action !== undefined && action !== null;
  if (Number(hasOption) + Number(hasText) + Number(enveloped) !== 1) {
    return invalid(res, 'send one answer: action and content');
  }
  if (enveloped && (action !== 'accept' || typeof content !== 'object' || content === null)) {
    return invalid(res, 'an answer is action accept with its content');
  }
  if (enveloped && JSON.stringify(content).length > MAX_CONTENT_CHARS) {
    return invalid(res, 'the answer is too long');
  }
  if (hasOption && (!Number.isInteger(optionIndex) || optionIndex < 0)) {
    return invalid(res, 'optionIndex must be a non-negative integer');
  }
  if (hasText && (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_CHARS)) {
    return invalid(res, 'text must be a non-empty string');
  }
  return relay(
    res,
    () =>
      answerAsk(req.user, {
        gateId,
        optionIndex: hasOption ? optionIndex : undefined,
        text: hasText ? text : undefined,
        ...(enveloped && { action, content }),
        idempotencyKey,
      }),
    'answer',
    (asked) => recordAnsweredQuestion({ userId: req.user.id, gateId, asked }),
  );
});

module.exports = router;
