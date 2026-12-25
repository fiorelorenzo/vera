/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, "What `/mcp` serves".
 *
 * The person's own switches for what tools outside Vera may reach, behind the head's session (a guest is refused by the guest gate).
 *
 *   GET  /api/tenant/outside/functions   { functions: [{ id, kind, name?, most, level, served }] }: what the person has in Vera, and the
 *                                        levels of each that something is served at today, so a page offers nothing that does nothing
 *   PUT  /api/tenant/outside/functions   { levels: { "<id>": "<level>" } }: each no further than the administrator's limit
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { outsideConfig } = require('~/server/services/outside/config');
const { choicesOf, choose } = require('~/server/services/outside/apps');
const access = require('~/server/services/outside/access');

/** The kinds of function a tool is served for, at `read` alone. */
const SERVED_KINDS = new Set(['memory', 'skills', 'projects']);
const served = (functions) =>
  functions.map((each) => ({
    ...each,
    served: SERVED_KINDS.has(each.kind) ? ['closed', 'read'] : [],
  }));

const router = express.Router();

router.use((_req, res, next) => (outsideConfig() ? next() : res.status(404).end()));
router.use(requireJwtAuth);

/** The person as the functions are worked out for: only someone who may let apps in has switches. */
const handled = (handler) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!(await access.mayLetIn(req.user))) {
      return res.status(403).json({ code: 'NOT_ALLOWED' });
    }
    return await handler(req, res);
  } catch (error) {
    logger.error(`[outside] the person's switches failed: ${error.message}`);
    return res.status(500).json({ code: 'OUTSIDE_UNAVAILABLE' });
  }
};

router.get(
  '/',
  handled(async (req, res) =>
    res.json({ functions: served(await choicesOf(req.user, outsideConfig())) }),
  ),
);

router.put(
  '/',
  handled(async (req, res) => {
    const config = outsideConfig();
    const levels = req.body?.levels;
    if (levels === null || typeof levels !== 'object' || Array.isArray(levels)) {
      return res.status(400).json({ code: 'INVALID_LEVELS' });
    }
    const chosen = await choose(req.user, config, levels);
    return chosen
      ? res.json({ functions: served(chosen) })
      : res.status(400).json({ code: 'INVALID_LEVELS' });
  }),
);

module.exports = router;
