/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The live run panel (LOR-334) and the task tray's data (LOR-596, LOR-598): a window onto a
 * dispatched worker's own output and what it waits on, and the signed-in person's way to answer,
 * proxied from the dispatch MCP server (dispatch-mcp/server.mjs, loopback-only, LOR-168) rather than
 * reading its out files directly, since that server already owns resolving an identifier to a run
 * record and refusing one it does not recognise.
 *
 * Every endpoint is behind the deployment's own session auth (`requireJwtAuth`), same as every other
 * tenant route a browser talks to (see `/inbox/stream` above):
 *
 *   GET  /api/tenant/runs                         the runs dispatch knows about, with what each waits on,
 *                                                 its conversation and (once over) its report. With
 *                                                 `?conversationId=`, only the runs asked for in that conversation.
 *   GET  /api/tenant/runs/counts                  per conversation, how many agents are live and waiting on the
 *                                                 person and how many ended unseen, most urgent first (the sidebar).
 *   GET  /api/tenant/runs/:id/events              the run's whole transcript, typed, in pages: `?cursor=` (the
 *                                                 sequence number of the last event the client has, 0 to start)
 *                                                 and `?limit=`; answers { events, nextCursor, more, finished }.
 *   GET  /api/tenant/runs/:id/stream              SSE: the run's lines from the start, then new ones as
 *                                                 they arrive, closed by the server once the run is over.
 *   POST /api/tenant/runs/:id/answer              his answer to the question the run is blocked on: an
 *                                                 option of the record by position, or free text.
 *   POST /api/tenant/runs/:id/gate/:gateId        an option of the Orca gate the run holds (a choice or
 *                                                 a screen handoff), through the escalation service.
 *   POST /api/tenant/runs/:id/gate/:gateId/link   what the service says about the screen or form a handoff or
 *                                                 password gate points at, passed through: `{ ok, profile }` for a
 *                                                 handoff (the page opens the screen in the head, through
 *                                                 `/api/tenant/screen/:profile/ticket`), never a link to follow.
 *   POST /api/tenant/runs/:id/stop                "Ferma l'incarico" (LOR-1050): the agent ends its turn and the run closes as stopped.
 *   POST /api/tenant/runs/:id/message             "Scrivi all'agente": his own note to an agent that is going, carried to it at once (LOR-1116).
 *   POST /api/tenant/runs/:id/subagents/:sub/message  a message to one running sub-agent of the run (LOR-1116).
 *   POST /api/tenant/runs/:id/subagents/:sub/stop     stops one running sub-agent; the agent and the others go on.
 *   POST /api/tenant/runs/:id/gate/:gateId/form   what the agent's plan or its own question looks like, from the gate (LOR-1117).
 *   POST /api/tenant/runs/:id/gate/:gateId/answer his answer to that plan (approve, refine) or form (its values, dismissed), never through the model.
 *   POST /api/tenant/runs/:id/retry               "Riprova": a run that did not finish, given again as a new one.
 *   GET  /api/tenant/runs/:id/changes             what a run changed, whole: its branch's diff by file and its pull request's state (LOR-1051).
 *   POST /api/tenant/runs/:id/seen                a run that ended was opened (LOR-675): it leaves his list.
 *   POST /api/tenant/runs/:id/dismiss             a run that ended was cleared: the same, by his tap.
 *   POST /api/tenant/runs/dismiss-finished        "clear all finished": every ended run he has not opened.
 *
 * The three clearing endpoints keep their mark on the run's own record (dispatch, per person) and tell
 * every open device of that person over the inbox stream (event `runs`), so a dismissal on one device
 * removes the run on the others within seconds. They are not behind any switch: clearing
 * a finished run answers nobody.
 *
 * Stop, message and retry are actions on a run the person owns and the same kind of click: dispatch answers a run that is not theirs as one that does
 * not exist (404), nothing of the request names a person, and the model reaches none of them (they are on dispatch's `/head` surface only).
 *
 * The answering endpoints are the person's own click, not the chat voice's: that voice has no route to
 * this server (it reaches dispatch through the `dispatch` mount's URL, a different surface) and `by` is
 * never read from the request. They are not a barrier against a dispatch worker, which runs as the same
 * user and can read the dispatch bearer and the gate key (docs/servers/dispatch.md). Every call
 * carries the signed identity of the signed-in session (`x-assistant-identity`,
 * LOR-637): dispatch and escalation stamp a run, its question and
 * its gate with their user and answer only their own, a session that cannot be signed is a 401, and the
 * stream's "is this run listed" check is against the caller's own list.
 *
 * The path-traversal boundary is the run index, not the character set: a stream identifier is
 * refused unless `list_runs` currently lists it, checked before the first `run_output` call
 * for it, so a string that never named a real run never reaches a lookup on the other side.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { getTransactionsConfig } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { requireIdentity } = require('~/server/services/tenantIdentityGuard');
const {
  listRuns,
  runOutput,
  answerRun,
  clearRun,
  clearFinishedRuns,
  stopRun,
  messageRun,
  subagentMessage,
  subagentStop,
  retryRun,
  runChanges,
  runCounts,
  runEvents,
} = require('~/server/services/TenantDispatchClient');
const {
  resolveGate,
  gateLink,
  gateForm,
  answerGateForm,
} = require('~/server/services/TenantEscalationClient');
const { announceRunsChanged } = require('~/server/services/tenantEvents');
const { trackStream } = require('~/server/services/tenantStreams');
const { runLedger } = require('~/server/services/tenantRunLedger');

const router = express.Router();

/** Matches the identifier shape dispatch-mcp's own worker path already accepts
 * (`/^\/worker\/([A-Za-z0-9._-]{1,64})$/` in server.mjs): a cheap rejection for garbage before
 * it is even worth checking against the run index. */
const VALID_IDENTIFIER = /^[A-Za-z0-9._-]{1,64}$/;

/** The shape of a conversation id the head sends, the same one dispatch accepts (a UUID). */
const VALID_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EVENTS_LIMIT = 1000;

const POLL_MS = Number(process.env.TENANT_RUN_POLL_MS ?? 1500);
/** Large enough that "the full scrollback" and "the tail `run_output` returns" are the same
 * call: a run's trace is one line per tool call and per message, hundreds at most, never near
 * this. */
const FULL_TAIL = 200_000;
/** The dispatch layer's own truth for "still going" (`LIVE_STATES` in
 * the dispatch script). Inverted rather than enumerated: a finished ad-hoc task
 * reads `state: "done"`, not `"finished"`, once the pickup loop has closed it out, and this
 * way a renamed or added terminal state still closes the stream instead of polling forever. */
const LIVE_STATES = new Set(['starting', 'running']);

function findRun(runs, identifier) {
  const needle = identifier.toLowerCase();
  return runs.find((r) => String(r.identifier ?? '').toLowerCase() === needle) ?? null;
}

/** A client-generated key per tap, so a retried request is the same answer and not a second one. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,80}$/;
const GATE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** What a refusal from dispatch or the escalation service means to the client. */
const ANSWER_STATUS = {
  invalid: 400,
  'not-found': 404,
  'no-question': 409,
  stale: 409,
  answered: 409,
  expired: 410,
};

/** Adds what only the head can say: whether a gate the run waits on can be answered
 * here (a choice or a handoff with options to tap). */
function withGateAnswerable(runs) {
  if (!Array.isArray(runs)) {
    return runs;
  }
  return runs.map((run) => {
    const gate = run?.waitingOn?.gate;
    if (!gate) {
      return run;
    }
    // A plan and an agent's own question carry no options to tap: the panel draws what the gate holds (LOR-1117).
    const headResolvable =
      gate.kind === 'plan' ||
      gate.kind === 'ask' ||
      ((gate.kind === 'gate' || gate.kind === 'handoff') && (gate.options?.length ?? 0) > 0);
    return { ...run, waitingOn: { ...run.waitingOn, gate: { ...gate, headResolvable } } };
  });
}

router.get('/', requireJwtAuth, requireIdentity('dispatch'), async (req, res) => {
  const { conversationId } = req.query;
  if (
    conversationId !== undefined &&
    (typeof conversationId !== 'string' || !VALID_CONVERSATION_ID.test(conversationId))
  ) {
    return res.status(400).json({ error: 'malformed conversation id' });
  }
  try {
    const runs =
      conversationId === undefined
        ? await listRuns(req.user)
        : await listRuns(req.user, { conversationId });
    /** A run that ended enters the spend ledger (LOR-704); the write never delays or fails the list. */
    try {
      void runLedger().observe(req.user, runs, { transactions: getTransactionsConfig(req.config) });
    } catch (error) {
      logger.warn('[tenant/runs] the spend ledger could not observe the runs', error);
    }
    res.json(withGateAnswerable(runs));
  } catch (error) {
    logger.error('[tenant/runs] list_runs failed', error);
    res.status(502).json({ error: 'dispatch is unreachable' });
  }
});

router.get('/counts', requireJwtAuth, requireIdentity('dispatch'), async (req, res) => {
  try {
    res.json(await runCounts(req.user));
  } catch (error) {
    logger.error('[tenant/runs] head_run_counts failed', error);
    res.status(502).json({ error: 'dispatch is unreachable' });
  }
});

/** What a refusal to read a run's events means to the client. */
const EVENTS_STATUS = { invalid: 400, 'not-found': 404 };

/** A whole-number query value in `[min, max]`, or null when it is not one. */
function wholeNumber(value, min, max) {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) {
    return null;
  }
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

router.get('/:identifier/events', requireJwtAuth, requireIdentity('dispatch'), async (req, res) => {
  const { identifier } = req.params;
  if (!VALID_IDENTIFIER.test(identifier)) {
    return res.status(400).json({ ok: false, code: 'invalid', reason: 'malformed run identifier' });
  }
  const cursor = req.query.cursor === undefined ? 0 : wholeNumber(req.query.cursor, 0, 1e9);
  const limit =
    req.query.limit === undefined ? undefined : wholeNumber(req.query.limit, 1, MAX_EVENTS_LIMIT);
  if (cursor === null || limit === null) {
    return res
      .status(400)
      .json({ ok: false, code: 'invalid', reason: 'cursor and limit must be whole numbers' });
  }
  try {
    const result = await runEvents(req.user, identifier, { cursor, limit });
    if (!result?.ok) {
      return res.status(EVENTS_STATUS[result?.code] ?? 502).json({
        ok: false,
        code: result?.code ?? 'unreachable',
        reason: result?.reason ?? 'dispatch refused',
      });
    }
    return res.json(result);
  } catch (error) {
    logger.error(`[tenant/runs] reading the events of ${identifier} failed`, error);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
  }
});

/** What a refusal to clear a run means to the client. */
const CLEAR_STATUS = { invalid: 400, 'not-found': 404, live: 409 };

/** `seen` and `dismiss` differ only in the mark they leave. */
function clearEndpoint(as) {
  return async (req, res) => {
    const { identifier } = req.params;
    if (!VALID_IDENTIFIER.test(identifier)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'malformed run identifier' });
    }
    try {
      const result = await clearRun(req.user, identifier, as);
      if (!result?.ok) {
        return res.status(CLEAR_STATUS[result?.code] ?? 502).json({
          ok: false,
          code: result?.code ?? 'unreachable',
          reason: result?.reason ?? 'dispatch refused',
        });
      }
      if (result.changed) {
        announceRunsChanged(req.user.id, [result.identifier ?? identifier]);
      }
      return res.json({ ok: true, changed: result.changed === true });
    } catch (error) {
      logger.error(`[tenant/runs] clearing ${identifier} failed`, error);
      return res
        .status(502)
        .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
    }
  };
}

router.post('/dismiss-finished', requireJwtAuth, requireIdentity('dispatch'), async (req, res) => {
  try {
    const result = await clearFinishedRuns(req.user);
    const cleared = Array.isArray(result?.cleared) ? result.cleared : [];
    if (cleared.length > 0) {
      announceRunsChanged(req.user.id, cleared);
    }
    return res.json({ ok: true, cleared });
  } catch (error) {
    logger.error('[tenant/runs] clearing the finished runs failed', error);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
  }
});

router.post(
  '/:identifier/seen',
  requireJwtAuth,
  requireIdentity('dispatch'),
  clearEndpoint('seen'),
);
router.post(
  '/:identifier/dismiss',
  requireJwtAuth,
  requireIdentity('dispatch'),
  clearEndpoint('dismissed'),
);

/** What a refusal to act on a run means to the client. */
const ACTION_STATUS = {
  invalid: 400,
  'not-found': 404,
  'not-live': 409,
  starting: 409,
  'not-running': 409,
  live: 409,
  'not-failed': 409,
  'already-retried': 409,
  refused: 409,
};

/** The three actions share their shape: the identifier's, a refusal as `{ ok: false, code, reason }` with a status by code, and every device of the
 * person told to refetch when something changed. `ask` calls dispatch; `changed` names the runs the answer touched. */
function actionEndpoint({ verb, validate, ask, changed }) {
  return async (req, res) => {
    const { identifier } = req.params;
    if (!VALID_IDENTIFIER.test(identifier)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'malformed run identifier' });
    }
    const refusal = validate?.(req.body ?? {});
    if (refusal) {
      return res.status(400).json({ ok: false, code: 'invalid', reason: refusal });
    }
    let result;
    try {
      result = await ask(req.user, identifier, req.body ?? {}, req);
    } catch (error) {
      logger.error(`[tenant/runs] ${verb} for ${identifier} failed`, error);
      return res
        .status(502)
        .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
    }
    if (!result?.ok) {
      return res.status(ACTION_STATUS[result?.code] ?? 502).json({
        ok: false,
        code: result?.code ?? 'unreachable',
        reason: result?.reason ?? 'dispatch refused',
      });
    }
    logger.info(`[tenant/runs] ${identifier} ${verb} by user ${req.user?.id}`);
    if (result.repeated !== true && result.changed !== false) {
      announceRunsChanged(req.user.id, changed(identifier, result));
    }
    return res.json(result);
  };
}

const NOTE_MAX = 4000;
const requireKey = ({ idempotencyKey }) =>
  typeof idempotencyKey === 'string' && IDEMPOTENCY_KEY.test(idempotencyKey)
    ? null
    : 'idempotencyKey is required';

router.post(
  '/:identifier/stop',
  requireJwtAuth,
  requireIdentity('dispatch'),
  actionEndpoint({
    verb: 'stopped',
    ask: (user, identifier) => stopRun(user, identifier),
    changed: (identifier) => [identifier],
  }),
);

router.post(
  '/:identifier/message',
  requireJwtAuth,
  requireIdentity('dispatch'),
  actionEndpoint({
    verb: 'written to',
    validate: (body) => {
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return 'text is required';
      }
      if (body.text.length > NOTE_MAX) {
        return `text is at most ${NOTE_MAX} characters`;
      }
      return requireKey(body);
    },
    ask: (user, identifier, body) =>
      messageRun(user, identifier, { text: body.text, idempotencyKey: body.idempotencyKey }),
    changed: (identifier) => [identifier],
  }),
);

/** A sub-agent's name as omp gives it: letters, digits and `. _ : -`. */
const SUBAGENT_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const subagentOf = (req) =>
  SUBAGENT_ID.test(req.params.subagentId) ? req.params.subagentId : null;

router.post(
  '/:identifier/subagents/:subagentId/message',
  requireJwtAuth,
  requireIdentity('dispatch'),
  (req, res, next) =>
    subagentOf(req)
      ? next()
      : res.status(400).json({ ok: false, code: 'invalid', reason: 'malformed sub-agent' }),
  actionEndpoint({
    verb: 'wrote to a sub-agent of',
    validate: (body) => {
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return 'text is required';
      }
      return body.text.length > NOTE_MAX ? `text is at most ${NOTE_MAX} characters` : null;
    },
    ask: (user, identifier, body, req) =>
      subagentMessage(user, identifier, { subagentId: req.params.subagentId, text: body.text }),
    changed: (identifier) => [identifier],
  }),
);

router.post(
  '/:identifier/subagents/:subagentId/stop',
  requireJwtAuth,
  requireIdentity('dispatch'),
  (req, res, next) =>
    subagentOf(req)
      ? next()
      : res.status(400).json({ ok: false, code: 'invalid', reason: 'malformed sub-agent' }),
  actionEndpoint({
    verb: 'stopped a sub-agent of',
    ask: (user, identifier, _body, req) =>
      subagentStop(user, identifier, { subagentId: req.params.subagentId }),
    changed: (identifier) => [identifier],
  }),
);

router.post(
  '/:identifier/retry',
  requireJwtAuth,
  requireIdentity('dispatch'),
  actionEndpoint({
    verb: 'retried',
    validate: requireKey,
    ask: (user, identifier, body) =>
      retryRun(user, identifier, { idempotencyKey: body.idempotencyKey }),
    changed: (identifier, result) => [identifier, result.identifier],
  }),
);

router.get(
  '/:identifier/changes',
  requireJwtAuth,
  requireIdentity('dispatch'),
  async (req, res) => {
    const { identifier } = req.params;
    if (!VALID_IDENTIFIER.test(identifier)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'malformed run identifier' });
    }
    try {
      const result = await runChanges(req.user, identifier);
      if (result?.code === 'not-found') {
        return res.status(404).json(result);
      }
      /** A branch git can no longer read is an answer (`ok: false` with the pull request still told), not a failure. */
      return res.json(result);
    } catch (error) {
      logger.error(`[tenant/runs] changes of ${identifier} failed`, error);
      return res
        .status(502)
        .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
    }
  },
);

router.post(
  '/:identifier/answer',
  requireJwtAuth,
  requireIdentity('dispatch'),
  async (req, res) => {
    const { identifier } = req.params;
    if (!VALID_IDENTIFIER.test(identifier)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'malformed run identifier' });
    }
    const { questionId, optionIndex, answer, idempotencyKey } = req.body ?? {};
    if (typeof questionId !== 'string' || !questionId || questionId.length > 64) {
      return res.status(400).json({ ok: false, code: 'invalid', reason: 'questionId is required' });
    }
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'idempotencyKey is required' });
    }
    const hasOption = optionIndex !== undefined && optionIndex !== null;
    const hasText = answer !== undefined && answer !== null;
    if (hasOption === hasText) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'send either optionIndex or answer' });
    }
    if (hasOption && !Number.isInteger(optionIndex)) {
      return res
        .status(400)
        .json({ ok: false, code: 'invalid', reason: 'optionIndex must be an integer' });
    }
    if (hasText && (typeof answer !== 'string' || !answer.trim())) {
      return res.status(400).json({ ok: false, code: 'invalid', reason: 'answer must be text' });
    }

    let result;
    try {
      result = await answerRun(req.user, identifier, {
        questionId,
        optionIndex: hasOption ? optionIndex : undefined,
        answer: hasText ? answer : undefined,
        idempotencyKey,
      });
    } catch (error) {
      logger.error(`[tenant/runs] answer for ${identifier} failed`, error);
      return res
        .status(502)
        .json({ ok: false, code: 'unreachable', reason: 'dispatch is unreachable' });
    }
    if (result?.ok) {
      logger.info(`[tenant/runs] ${identifier} answered by user ${req.user?.id}`);
      return res.json(result);
    }
    return res
      .status(ANSWER_STATUS[result?.code] ?? 409)
      .json(result ?? { ok: false, code: 'unreachable' });
  },
);

/** Both gate endpoints: the shape of the ids, then the escalation service decides. */
function gateEndpoint(call) {
  return async (req, res) => {
    const { identifier, gateId } = req.params;
    if (!VALID_IDENTIFIER.test(identifier) || !GATE_ID.test(gateId)) {
      return res.status(400).json({ ok: false, code: 'invalid', reason: 'malformed identifier' });
    }
    const refusal = call.validate?.(req.body ?? {});
    if (refusal) {
      return res.status(400).json({ ok: false, code: 'invalid', reason: refusal });
    }
    let outcome;
    try {
      outcome = await call.run({ identifier, gateId, body: req.body ?? {}, user: req.user });
    } catch (error) {
      logger.error(`[tenant/runs] gate ${gateId} of ${identifier}: escalation unreachable`, error);
      return res
        .status(502)
        .json({ ok: false, code: 'unreachable', reason: 'escalation is unreachable' });
    }
    if (outcome.body?.ok) {
      logger.info(
        `[tenant/runs] gate ${gateId} of ${identifier} ${call.verb} by user ${req.user?.id}`,
      );
    }
    const status = outcome.status >= 400 || outcome.body?.ok ? outcome.status : 502;
    return res.status(status).json(outcome.body ?? { ok: false, code: 'unreachable' });
  };
}

router.post(
  '/:identifier/gate/:gateId',
  requireJwtAuth,
  requireIdentity('escalation'),
  gateEndpoint({
    verb: 'resolved',
    validate: ({ optionIndex, idempotencyKey }) => {
      if (!Number.isInteger(optionIndex) || optionIndex < 0) {
        return 'optionIndex must be an integer';
      }
      if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        return 'idempotencyKey is required';
      }
      return null;
    },
    run: ({ identifier, gateId, body, user }) =>
      resolveGate(user, {
        identifier,
        gateId,
        optionIndex: body.optionIndex,
        idempotencyKey: body.idempotencyKey,
      }),
  }),
);

router.post(
  '/:identifier/gate/:gateId/link',
  requireJwtAuth,
  requireIdentity('escalation'),
  gateEndpoint({
    verb: 'link fetched',
    run: ({ identifier, gateId, user }) => gateLink(user, { identifier, gateId }),
  }),
);

router.post(
  '/:identifier/gate/:gateId/form',
  requireJwtAuth,
  requireIdentity('escalation'),
  gateEndpoint({
    verb: 'form fetched',
    run: ({ identifier, gateId, user }) => gateForm(user, { identifier, gateId }),
  }),
);

router.post(
  '/:identifier/gate/:gateId/answer',
  requireJwtAuth,
  requireIdentity('escalation'),
  gateEndpoint({
    verb: 'answered',
    validate: ({ answer, idempotencyKey }) => {
      if (answer == null || typeof answer !== 'object' || Array.isArray(answer)) {
        return 'answer must be an object';
      }
      if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        return 'idempotencyKey is required';
      }
      return null;
    },
    run: ({ identifier, gateId, body, user }) =>
      answerGateForm(user, {
        identifier,
        gateId,
        answer: body.answer,
        idempotencyKey: body.idempotencyKey,
      }),
  }),
);

router.get('/:identifier/stream', requireJwtAuth, requireIdentity('dispatch'), async (req, res) => {
  const { identifier } = req.params;
  if (!VALID_IDENTIFIER.test(identifier)) {
    return res.status(400).json({ error: 'malformed run identifier' });
  }

  let runs;
  try {
    runs = await listRuns(req.user);
  } catch (error) {
    logger.error('[tenant/runs] list_runs failed', error);
    return res.status(502).json({ error: 'dispatch is unreachable' });
  }
  if (!findRun(runs, identifier)) {
    return res.status(404).json({ error: 'no such run' });
  }

  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const write = (name, data) => {
    if (res.writableEnded) {
      return;
    }
    res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    if (typeof res.flush === 'function') {
      res.flush();
    }
  };

  let sent = 0;
  let sentRows = '';
  let closed = false;
  let sawTerminal = false;

  const poll = async () => {
    if (closed) {
      return;
    }
    try {
      const [output, freshRuns] = await Promise.all([
        runOutput(req.user, identifier, { tail: FULL_TAIL }),
        listRuns(req.user),
      ]);
      const record = findRun(freshRuns, identifier);
      // A run can leave the index (its record aged out) after this stream already opened;
      // `run_output` still reads the file it wrote at reservation time, and its own `state`
      // is the fallback for exactly that gap.
      const state = record?.state ?? output?.state ?? 'stale';
      const lines = output?.output ? output.output.split('\n') : [];
      if (lines.length > sent) {
        write('lines', { lines: lines.slice(sent) });
        sent = lines.length;
      }
      // The typed events as rows (a tool call is one row that changes from running to done), plan and
      // usage, sent only when they changed. The lines above stay for a client that predates them.
      if (Array.isArray(output?.rows)) {
        const payload = { rows: output.rows, plan: output.plan ?? [], usage: output.usage ?? null };
        const serialized = JSON.stringify(payload);
        if (serialized !== sentRows) {
          sentRows = serialized;
          write('rows', payload);
        }
      }
      write('state', {
        state,
        waitingOn: withGateAnswerable(record ? [record] : [])[0]?.waitingOn ?? null,
        exitCode: output?.exitCode ?? null,
        report: output?.report ?? null,
      });
      if (!LIVE_STATES.has(state)) {
        if (sawTerminal) {
          // Second consecutive terminal read: the closing `run.ended` event was already written
          // before the record's own state flipped, so nothing is lost by closing now. One extra poll, never a loop, is the hedge against reading the
          // record a beat before the file.
          write('end', { state });
          closed = true;
          res.end();
          return;
        }
        sawTerminal = true;
      } else {
        sawTerminal = false;
      }
    } catch (error) {
      logger.error(`[tenant/runs] poll failed for ${identifier}`, error);
      write('error', { message: 'lost contact with dispatch' });
    }
  };

  await poll();
  const timer = setInterval(poll, POLL_MS);
  const beat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
      if (typeof res.flush === 'function') {
        res.flush();
      }
    }
  }, 20_000);

  /** Both the person leaving and the head ending the stream for an update (`tenantStreams`) end up here. */
  const cleanup = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(beat);
  };
  trackStream(res, () => {
    cleanup();
    res.end();
  });
  req.on('close', cleanup);
  res.on('close', cleanup);
  if (res.destroyed) {
    // The person left while the first poll was in flight: no 'close' is coming for these timers.
    cleanup();
  }
});

module.exports = router;
