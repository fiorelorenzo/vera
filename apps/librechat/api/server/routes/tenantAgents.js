/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The agents the signed-in person made for themselves. The person is `req.user` of the verified session, never a query or a
 * body: somebody else's agent is not found, an administrator's asking included, and a guest has none. A saved agent runs
 * (`services/ownAgents.js`), is its person's alone (`services/ownAgentDoors.js`), is a voice to the host services and holds its
 * connectors at their levels (`services/ownAgentLevels.js`). The Agents page makes them (`client/src/components/MyAgents`);
 * every route answers 404 unless `VERA_OWN_AGENTS` is `true`.
 *
 *   GET    /api/tenant/agents              { agents, draft }; an agent that lost a connector says which (`lost`)
 *   GET    /api/tenant/agents/options      { connectors: [{ server, label, logo, mine, levels, missing }], look, answer, limits }
 *   POST   /api/tenant/agents/draft        { empty: true } | { from: id } | { edit: id, version }: { draft, dropped }
 *                                          { sentence }: { sheet, asked, failed? }, a sheet prepared from it (`ownAgentDraft.js`);
 *                                          nothing is written. One at a time (`draft_busy`) and 20 an hour (`draft_limit`) a
 *                                          person; none for who has no room for one more agent (`agent_limit`)
 *   PUT    /api/tenant/agents/draft        { draft: id } and any of name, description, look, answer, instructions, model,
 *                                          connectors: { draft, dropped }
 *   POST   /api/tenant/agents/draft/save   { draft: id }: { agent, dropped }
 *   DELETE /api/tenant/agents/draft        { ok }
 *   PUT    /api/tenant/agents/trial        the sheet's fields, `draft` (the one tried last) and `edit`: { draft, dropped },
 *                                          the draft a chat turn on `agent_own_<draft>` then tries (`ownAgentTrial.js`)
 *   DELETE /api/tenant/agents/trial        { draft: id }: { ok }, the trial's chat and draft gone
 *   DELETE /api/tenant/agents/:id          { ok }
 *
 * What the move from the old builder has to say (`services/ownAgentImport.js`) is `imported` of the list, when there is
 * anything: `{ came: [{ name, lost }], shared: [{ name, by? }], waiting: [{ id, name }] }`.
 *
 *   POST   /api/tenant/agents/import/:agentId  a waiting one, brought over now: { agent }
 *   DELETE /api/tenant/agents/import/notice    { ok }, `came` and `shared` read
 *   DELETE /api/tenant/agents/import/waiting   { ok }, the waiting ones left as they are
 *
 * `dropped` names the servers asked for that the person does not reach now. A refusal is `{ error, code }`, with `field`
 * where it is about one field of the sheet, and `current`, the record as it is now, where the request was made of an older
 * one (`draft_changed`: another draft is in its place; `agent_changed`: the agent was saved since `version`).
 */
const express = require('express');
const { personLanguage } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const { isGuest } = require('~/server/services/guestRole');
const agents = require('~/server/services/tenantOwnAgents');
const { prepareSheet } = require('~/server/services/ownAgentDraft');
const moved = require('~/server/services/ownAgentImport');
const ownAgents = require('~/server/services/ownAgents');
const { SENTENCE_MAX } = require('~/server/services/ownAgentDraftRules');
const draftLimiter = require('~/server/middleware/limiters/tenantAgentDraftLimiter');

const router = express.Router();

const missing = (res) => res.status(404).json({ error: 'not found', code: 'not_found' });

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (process.env.VERA_OWN_AGENTS !== 'true') return missing(res);
  return next();
});

router.use(requireJwtAuth, (req, res, next) => (isGuest(req.user) ? missing(res) : next()));

/** The answer to a request that `error` ended. */
const refused = (req, res, error) => {
  if (error instanceof agents.AgentRefusal) {
    const { message, code, field, current } = error;
    return res
      .status(error.status)
      .json({ error: message, code, ...(field && { field }), ...(current && { current }) });
  }
  logger.error(`[tenant/agents] ${req.method} failed: ${error?.message ?? error}`);
  return res.status(500).json({ error: 'could not do that' });
};

const answer = (work) => async (req, res) => {
  try {
    return res.json(await work(req));
  } catch (error) {
    return refused(req, res, error);
  }
};

router.get(
  '/',
  configMiddleware,
  answer(async (req) => {
    const [list, imported] = await Promise.all([
      agents.listAgents(req.user, personLanguage(req.headers)),
      moved.noticeFor(req.user, req.config),
    ]);
    return { ...list, ...(imported && { imported }) };
  }),
);
router.delete(
  '/import/notice',
  answer(async (req) => {
    await moved.dismissReport(req.user);
    return { ok: true };
  }),
);
router.delete(
  '/import/waiting',
  configMiddleware,
  answer(async (req) => {
    await moved.leaveWaiting(req.user, req.config);
    return { ok: true };
  }),
);
router.post(
  '/import/:agentId',
  configMiddleware,
  answer(async (req) => {
    await agents.assertRoom(req.user);
    if (!(await ownAgents.installationFirstAgent())) {
      throw new agents.AgentRefusal(409, 'not_ready', 'the installation has no agent yet');
    }
    const agent = await moved.importByHand(req.user, req.params.agentId, req.config);
    if (!agent) {
      throw new agents.AgentRefusal(404, 'not_found', 'there is no such agent');
    }
    return { agent };
  }),
);
router.get(
  '/options',
  configMiddleware,
  answer((req) => agents.optionsFor(req.user, req.config)),
);
/** What a sheet must say of what it was made from: without it, it could write over another's work. */
const named = (value, what) => {
  if (typeof value !== 'string') {
    throw new agents.AgentRefusal(400, 'invalid', `${what} is named`);
  }
  return value;
};

/** A body that asks for a sheet from a sentence, checked; any other goes on to the drafts below. */
const sentenceOnly = (req, res, next) => {
  const { sentence, ...rest } = req.body ?? {};
  if (sentence === undefined) {
    return next('route');
  }
  const refuse = (code, error) => res.status(400).json({ error, code, field: 'sentence' });
  if (Object.keys(rest).length > 0 || typeof sentence !== 'string' || !sentence.trim()) {
    return refuse('invalid', 'a sentence is a text, asked for alone');
  }
  if (sentence.trim().length > SENTENCE_MAX) {
    return refuse('too_long', `a sentence holds at most ${SENTENCE_MAX} characters`);
  }
  return next();
};

/** No model call for a sheet that could never be saved. */
const roomForOne = async (req, res, next) => {
  try {
    await agents.assertRoom(req.user);
  } catch (error) {
    return refused(req, res, error);
  }
  return next();
};

/** The people a sheet is being prepared for. */
const preparing = new Set();
/** Before the hourly count, so that a request refused here is not one of them. */
const oneAtATime = (req, res, next) => {
  /* Who left already has no `close` to come, and would hold their place for good. */
  if (res.destroyed) {
    return undefined;
  }
  if (preparing.has(req.user.id)) {
    return res.status(409).json({ error: 'one is being prepared already', code: 'draft_busy' });
  }
  preparing.add(req.user.id);
  res.once('close', () => preparing.delete(req.user.id));
  return next();
};

router.post(
  '/draft',
  sentenceOnly,
  roomForOne,
  configMiddleware,
  oneAtATime,
  draftLimiter,
  answer(async (req) => {
    /* The person who leaves stops the call. */
    const leaving = new AbortController();
    const { res } = req;
    res.once('close', () => !res.writableFinished && leaving.abort());
    if (res.destroyed) {
      leaving.abort();
    }
    return prepareSheet({
      user: req.user,
      config: req.config,
      sentence: req.body.sentence.trim(),
      signal: leaving.signal,
    });
  }),
);
router.post(
  '/draft',
  answer((req) => {
    if (req.body?.edit !== undefined) {
      named(req.body.version, 'the version an edit starts from');
    }
    return agents.makeDraft(req.user, req.body);
  }),
);
router.put(
  '/draft',
  answer((req) => {
    const { draft, ...fields } = req.body ?? {};
    return agents.changeDraft(req.user, fields, named(draft, 'the draft'));
  }),
);
router.post(
  '/draft/save',
  configMiddleware,
  answer((req) => agents.saveDraft(req.user, named(req.body?.draft, 'the draft'), req.config)),
);
router.delete(
  '/draft',
  answer(async (req) => {
    await agents.discardDraft(req.user);
    return { ok: true };
  }),
);
router.put(
  '/trial',
  answer((req) => agents.prepareTrial(req.user, req.body)),
);
router.delete(
  '/trial',
  answer(async (req) => {
    await agents.discardTrial(req.user, named(req.body?.draft, 'the draft'));
    return { ok: true };
  }),
);
router.delete(
  '/:id',
  answer(async (req) => {
    await agents.deleteAgent(req.user, req.params.id);
    return { ok: true };
  }),
);

module.exports = router;
