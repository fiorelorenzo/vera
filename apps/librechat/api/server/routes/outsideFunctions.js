/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "What `/mcp` serves".
 *
 * The person's own switches for what tools outside Vera may reach, behind the head's session (a guest is refused by the guest gate).
 *
 *   GET  /api/tenant/outside/functions   { functions: [{ id, kind, name?, most, level, served, signIn? }] }: what the person has in Vera,
 *                                        the levels of each that something is served at today, so a page offers nothing that does
 *                                        nothing, and `signIn` on a connector they have to sign in to before an app gets anything of it
 *   PUT  /api/tenant/outside/functions   { levels: [{ id, level }] }: each no further than the administrator's limit. A list,
 *                                        since a connector's name may hold a dot, which the request sanitizer drops from a key
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { outsideConfig } = require('~/server/services/outside/config');
const { choicesOf, choose } = require('~/server/services/outside/apps');
const access = require('~/server/services/outside/access');
const { awaitingSignIn } = require('~/server/services/outside/connectors');

/** The levels something is served at by kind of function: only a connector sends. */
const SERVED = {
  memory: ['closed', 'read', 'write'],
  skills: ['closed', 'read', 'write'],
  projects: ['closed', 'read', 'write'],
  connector: ['closed', 'read', 'write', 'send'],
  voice: ['closed', 'open'],
};
const levelsServed = (kind) => SERVED[kind] ?? [];
const connectorOf = (id) => id.slice('connector:'.length);

/** The switches as the page draws them: the levels each is served at, and the connectors awaiting a sign-in. */
async function shown(person, functions) {
  const open = functions.filter((each) => each.kind === 'connector' && each.most !== 'closed');
  const waiting = await awaitingSignIn(
    person,
    open.map((each) => connectorOf(each.id)),
  ).catch((error) => {
    logger.warn(`[outside] the sign-ins could not be read: ${error.message}`);
    return new Set();
  });
  return functions.map((each) => ({
    ...each,
    served: levelsServed(each.kind),
    ...(each.kind === 'connector' && waiting.has(connectorOf(each.id)) ? { signIn: true } : {}),
  }));
}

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
    res.json({ functions: await shown(req.user, await choicesOf(req.user, outsideConfig())) }),
  ),
);

router.put(
  '/',
  handled(async (req, res) => {
    const config = outsideConfig();
    const list = req.body?.levels;
    const fits = (each) => typeof each?.id === 'string' && typeof each.level === 'string';
    if (!Array.isArray(list) || list.length === 0 || !list.every(fits)) {
      return res.status(400).json({ code: 'INVALID_LEVELS' });
    }
    const levels = Object.fromEntries(list.map(({ id, level }) => [id, level]));
    const chosen = await choose(req.user, config, levels);
    return chosen
      ? res.json({ functions: await shown(req.user, chosen) })
      : res.status(400).json({ code: 'INVALID_LEVELS' });
  }),
);

module.exports = router;
