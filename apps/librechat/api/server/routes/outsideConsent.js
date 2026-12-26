/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, rules S4, S5, S11 and S12.
 *
 * The request screen's half of the sign-in for apps, under `/oauth/interaction/:uid`: what is asked and the person's answer, behind
 * the head's own session (`requireJwtAuth`: password, passkey or company sign-in, a guest refused by the guest gate). The request is
 * the one this browser started (the authorization server's cookie, bound to this path), and the answer is taken only from a page of
 * the installation: a bearer token no other site holds, and the browser's own `Origin`.
 *
 *   GET  /:uid/details     who asks, where the person returns, what it would reach and for how long
 *   POST /:uid/decision    { accept, person, app, days, confirmed }: answers { redirect }, where the browser goes next
 *
 * Over https a browser holds one waiting request at a time (`provider.js`): the screen of one that another replaced is told so.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { outsideConfig, SCOPE } = require('~/server/services/outside/config');
const { providerFor } = require('~/server/services/outside/provider');
const { describeApp, durations, reachOf } = require('~/server/services/outside/apps');
const access = require('~/server/services/outside/access');
const { claim } = require('~/server/services/outside/store');

const router = express.Router({ mergeParams: true });

/** The request screen and its answer do not exist while the feature is off. */
const whileOn = (_req, res, next) => (outsideConfig() ? next() : res.status(404).end());
router.use(whileOn);

/**
 * The request this browser is answering, with its app; `{ replaced: true }` when it started another since; null when it expired, was
 * answered, or is another browser's.
 */
async function pending(req, res) {
  const provider = await providerFor(outsideConfig());
  let interaction;
  try {
    interaction = await provider.interactionDetails(req, res);
  } catch (error) {
    if (error.name === 'SessionNotFound') {
      return null;
    }
    throw error;
  }
  if (interaction.uid !== req.params.uid) {
    return { replaced: true };
  }
  if (interaction.result) {
    return null;
  }
  const client = await provider.Client.find(interaction.params.client_id);
  return client ? { provider, interaction, client } : null;
}

const gone = (res) => res.status(404).json({ code: 'REQUEST_EXPIRED' });

const answer = (handle) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const request = await pending(req, res);
    if (!request) {
      return gone(res);
    }
    return request.replaced
      ? res.status(409).json({ code: 'REQUEST_REPLACED' })
      : await handle(req, res, request);
  } catch (error) {
    logger.error(`[outside] the request screen failed: ${error.message}`);
    return res.status(500).json({ code: 'OUTSIDE_UNAVAILABLE' });
  }
};

router.get(
  '/:uid/details',
  requireJwtAuth,
  answer(async (req, res, { interaction, client }) => {
    const config = outsideConfig();
    const app = describeApp(client, interaction.params.redirect_uri);
    const person = { id: req.user.id, name: req.user.name || req.user.username };
    if (!(await access.mayLetIn(req.user))) {
      return res.json({ person, app, allowed: false });
    }
    const [reach, endedAt] = await Promise.all([
      reachOf(req.user, config),
      access.lastEnded(req.user.id, client.clientId),
    ]);
    return res.json({
      person,
      app,
      allowed: true,
      reach,
      previousEnded: endedAt,
      days: durations(config.maxDays, app.known),
    });
  }),
);

/** What the answer makes: the grant the authorization server issues under, and the record of the access. */
async function accept({ provider, interaction, client }, user, days) {
  const config = outsideConfig();
  const { params } = interaction;
  const grant = new provider.Grant({
    accountId: user.id,
    clientId: client.clientId,
    expiresIn: days * 24 * 60 * 60,
  });
  const oidc = String(params.scope ?? '')
    .split(' ')
    .filter((scope) => scope === 'openid' || scope === 'offline_access');
  if (oidc.length > 0) {
    grant.addOIDCScope(oidc.join(' '));
  }
  grant.addResourceScope(config.resource, SCOPE);
  const grantId = await grant.save();
  await access.give({
    user,
    grantId,
    clientId: client.clientId,
    name: describeApp(client, params.redirect_uri).name,
    days,
    pending: true,
  });
  return grantId;
}

router.post(
  '/:uid/decision',
  requireJwtAuth,
  (req, res, next) =>
    req.headers.origin === outsideConfig().origin
      ? next()
      : res.status(403).json({ code: 'FOREIGN_ORIGIN' }),
  answer(async (req, res, request) => {
    const config = outsideConfig();
    const { provider, interaction, client } = request;
    const body = req.body ?? {};
    /** The screen says who is answering: an answer from a screen drawn for somebody else is not taken. */
    if (body.person !== req.user.id) {
      return res.status(409).json({ code: 'PERSON_CHANGED' });
    }
    /** One answer a request: of two arriving together, one is taken. */
    const send = async (answered) => {
      if (!(await claim('Interaction', interaction.uid))) {
        return gone(res);
      }
      const result = typeof answered === 'function' ? await answered() : answered;
      const redirect = await provider.interactionResult(req, res, result, {
        mergeWithLastSubmission: false,
      });
      return res.json({ redirect });
    };
    if (body.accept !== true) {
      return send({ error: 'access_denied', error_description: 'the person refused' });
    }
    if (!(await access.mayLetIn(req.user))) {
      return res.status(403).json({ code: 'NOT_ALLOWED' });
    }
    if (interaction.params.resource !== config.resource) {
      return send({
        error: 'invalid_target',
        error_description: `resource must be ${config.resource}`,
      });
    }
    const app = describeApp(client, interaction.params.redirect_uri);
    /* An app's description is read again, and may say another name than a screen left open showed. */
    if (body.app !== app.name) {
      return res.status(409).json({ code: 'APP_CHANGED' });
    }
    if (!app.known && body.confirmed !== true) {
      return res.status(400).json({ code: 'CONFIRMATION_REQUIRED' });
    }
    if (!durations(config.maxDays, app.known).options.includes(body.days)) {
      return res.status(400).json({ code: 'INVALID_DAYS' });
    }
    return send(async () => ({
      login: { accountId: req.user.id, remember: false },
      consent: { grantId: await accept(request, req.user, body.days) },
    }));
  }),
);

/**
 * The request screen itself is the app's shell: this marks it as a page no site may frame, the installation's own included
 * (`index.js`, `sendIndexHtml`), and keeps its address out of referrers.
 */
router.page = [
  whileOn,
  (_req, res, next) => {
    res.locals.neverFramed = true;
    res.set('Referrer-Policy', 'no-referrer');
    next();
  },
];

/** Express middleware after the screen's own routes: a path that reads as one of the screen's, decoded and with its slashes merged, is 404. */
function noOtherScreen(req, res, next) {
  let path = req.path;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* Kept as sent. */
  }
  return /^\/+oauth\/+interaction(\/|$)/i.test(path) ? res.status(404).end() : next();
}

module.exports = router;
module.exports.noOtherScreen = noOtherScreen;
