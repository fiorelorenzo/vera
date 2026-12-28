/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The agents the signed-in person made for themselves. The person is `req.user` of the verified session, never a query or a
 * body: somebody else's agent is not found, an administrator's asking included, and a guest has none. A saved agent runs
 * (`services/ownAgents.js`) and is its person's alone (`services/ownAgentDoors.js`), but its limits and the services' knowledge
 * of it are not built, so every route answers 404 unless `VERA_OWN_AGENTS` is `true`.
 *
 *   GET    /api/tenant/agents              { agents, draft }
 *   GET    /api/tenant/agents/options      { connectors: [{ server, label, logo, mine }], look, answer, limits }
 *   POST   /api/tenant/agents/draft        { empty: true } | { from: id } | { edit: id }: { draft, dropped }; { sentence } is 501
 *   PUT    /api/tenant/agents/draft        any of name, description, look, answer, instructions, model, connectors: { draft, dropped }
 *   POST   /api/tenant/agents/draft/save   { agent, dropped }
 *   DELETE /api/tenant/agents/draft        { ok }
 *   DELETE /api/tenant/agents/:id          { ok }
 *
 * `dropped` names the servers asked for that the person does not reach now. A refusal is `{ error, code }`.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { isGuest } = require('~/server/services/guestRole');
const agents = require('~/server/services/tenantOwnAgents');

const router = express.Router();

const missing = (res) => res.status(404).json({ error: 'not found', code: 'not_found' });

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  /*
   * Closed until the agents can be opened: delete this line to open the routes. Before that, a connector's whole-server entry
   * must not bring back a tool every voice of the installation denies (the levels, not built yet).
   */
  if (process.env.VERA_OWN_AGENTS !== 'true') return missing(res);
  return next();
});

router.use(requireJwtAuth, (req, res, next) => (isGuest(req.user) ? missing(res) : next()));

const answer = (work) => async (req, res) => {
  try {
    return res.json(await work(req));
  } catch (error) {
    if (error instanceof agents.AgentRefusal) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    logger.error(`[tenant/agents] ${req.method} failed: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not do that' });
  }
};

router.get(
  '/',
  answer((req) => agents.listAgents(req.user)),
);
router.get(
  '/options',
  answer((req) => agents.optionsFor(req.user)),
);
router.post(
  '/draft',
  answer((req) => agents.makeDraft(req.user, req.body)),
);
router.put(
  '/draft',
  answer((req) => agents.changeDraft(req.user, req.body)),
);
router.post(
  '/draft/save',
  answer((req) => agents.saveDraft(req.user)),
);
router.delete(
  '/draft',
  answer(async (req) => {
    await agents.discardDraft(req.user);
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
