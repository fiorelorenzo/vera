/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The signed-in person's own version of the first agent. The person is `req.user` of the verified session, never a query or a
 * body, and a guest has none.
 *
 *   GET    /api/tenant/vera          { agentId, look: { own, starting } | null, answer, off, services }: what they chose, the
 *                                    look the installation gives her (`null` with faces off) and the services they could let
 *                                    her use, each { name, title, mine }; 404 where they may not use her
 *   PUT    /api/tenant/vera/look     { character | color | accessory | glasses }: one part; null puts it back
 *   PUT    /api/tenant/vera/answer   { length | tone | address }: one part; null puts it back
 *   PUT    /api/tenant/vera/tools    { server, on }: one service of `services`, taken away or given back
 *   DELETE /api/tenant/vera/look     the whole look back to the installation's
 *   DELETE /api/tenant/vera/answer   the whole way of answering back to the installation's
 *
 * Every write answers { look, answer, off } as they are now.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { liveTenantFace } = require('~/server/services/tenantFace');
const { isPerson } = require('~/server/services/guestRole');
const { VOICE, PERSON_SPECS, personFace } = require('~/server/services/personApp');
const { canUseVoice } = require('~/server/services/tenantAccess');
const {
  LOOK_VALUES,
  ANSWER_VALUES,
  rootSpec,
  choicesOf,
  servicesFor,
} = require('~/server/services/tenantVera');
const { isLookOrAnswerPart } = require('~/server/services/tenantAgentParts');
const { setUserVera, setUserVeraServer } = require('~/models');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return next();
});

router.use(requireJwtAuth, configMiddleware, express.json({ limit: '1kb' }));

/** Only a person who may use the first agent has a version of it: `req.vera`. A guest may use none. */
router.use((req, res, next) => {
  /* Somebody only in a team has their own, in the product's face; no service of the installation is hers (`personApp.js`). */
  if (isPerson(req.user)) {
    req.vera = { name: VOICE, agentId: PERSON_SPECS.list[0].preset.agent_id, person: true };
    return next();
  }
  const spec = rootSpec(req.config?.modelSpecs);
  if (!spec?.preset?.agent_id || !canUseVoice(req.user, spec.name)) {
    return res.status(404).json({ error: 'there is no first agent for you here' });
  }
  req.vera = { name: spec.name, agentId: spec.preset.agent_id };
  return next();
});

const failed = (res, error) => {
  logger.error(`[tenant/vera] could not be saved: ${error?.message ?? error}`);
  return res.status(500).json({ error: 'could not save that' });
};

router.get('/', async (req, res) => {
  try {
    const [face, services] = await Promise.all([
      req.vera.person ? personFace(req.user) : liveTenantFace(req.user),
      req.vera.person ? [] : servicesFor(req, req.vera.agentId),
    ]);
    const { look, answer, off } = choicesOf(req.user);
    return res.json({
      agentId: req.vera.agentId,
      look: face ? { own: look, starting: face.looks?.[req.vera.name] ?? null } : null,
      answer,
      off,
      services,
    });
  } catch (error) {
    logger.error(`[tenant/vera] could not be read: ${error?.message ?? error}`);
    return res.status(500).json({ error: 'could not read your Vera' });
  }
});

/** One part of `look` or of `answer`, checked against what the head knows. */
function writePart(part, values) {
  return async (req, res) => {
    const set = Object.entries(req.body ?? {});
    if (set.length !== 1) {
      return res.status(400).json({ error: `one of ${Object.keys(values).join(', ')} at a time` });
    }
    const [[key, value]] = set;
    if (!isLookOrAnswerPart(values, key, value)) {
      return res.status(400).json({ error: `${part} has no such value` });
    }
    try {
      return res.json(choicesOf(await setUserVera(req.user.id, `${part}.${key}`, value)));
    } catch (error) {
      return failed(res, error);
    }
  };
}

router.put('/look', writePart('look', LOOK_VALUES));
router.put('/answer', writePart('answer', ANSWER_VALUES));

router.put('/tools', async (req, res) => {
  const { server, on } = req.body ?? {};
  if (typeof server !== 'string' || typeof on !== 'boolean') {
    return res.status(400).json({ error: 'server and on are required' });
  }
  try {
    /* Only a service she could use for this person: a name from anywhere else is refused, so `off` holds nothing else. */
    const services = await servicesFor(req, req.vera.agentId);
    if (!services.some((service) => service.name === server)) {
      return res.status(400).json({ error: 'no such service' });
    }
    return res.json(choicesOf(await setUserVeraServer(req.user.id, server, on)));
  } catch (error) {
    return failed(res, error);
  }
});

for (const part of ['look', 'answer']) {
  router.delete(`/${part}`, async (req, res) => {
    try {
      return res.json(choicesOf(await setUserVera(req.user.id, part, null)));
    } catch (error) {
      return failed(res, error);
    }
  });
}

module.exports = router;
