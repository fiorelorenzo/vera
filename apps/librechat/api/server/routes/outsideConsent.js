/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, rules S4, S5, S11 and S12.
 *
 * The request screen's half of the sign-in for apps, under `/oauth/interaction/:uid`: what is asked and the person's answer, behind
 * the head's own session (`requireJwtAuth`: password, passkey or company sign-in, a guest refused by the guest gate). The request is
 * the one this browser started (the authorization server's cookie, bound to this path), and the answer is taken only from a page of
 * the installation: a bearer token no other site holds, and the browser's own `Origin`.
 *
 *   GET  /:uid/details     who asks, where the person returns, what it would reach and for how long
 *   POST /:uid/decision    { accept, person, days, confirmed }: answers { redirect }, where the browser goes next
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { outsideConfig, SCOPE } = require('~/server/services/outside/config');
const { providerFor } = require('~/server/services/outside/provider');
const { describeApp, durations, reachOf } = require('~/server/services/outside/apps');
const access = require('~/server/services/outside/access');

const router = express.Router({ mergeParams: true });

/** The request screen and its answer do not exist while the feature is off. */
const whileOn = (_req, res, next) => (outsideConfig() ? next() : res.status(404).end());
router.use(whileOn);

/** The request this browser is answering, with its app, or null when it expired, was answered, or is another browser's. */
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
  if (interaction.uid !== req.params.uid || interaction.result) {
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
    return request ? await handle(req, res, request) : gone(res);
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
    if (!access.mayConnect(req.user)) {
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
    const send = async (result) => {
      const redirect = await provider.interactionResult(req, res, result, {
        mergeWithLastSubmission: false,
      });
      return res.json({ redirect });
    };
    if (body.accept !== true) {
      return send({ error: 'access_denied', error_description: 'the person refused' });
    }
    if (!access.mayConnect(req.user)) {
      return res.status(403).json({ code: 'NOT_ALLOWED' });
    }
    if (interaction.params.resource !== config.resource) {
      return send({
        error: 'invalid_target',
        error_description: `resource must be ${config.resource}`,
      });
    }
    const app = describeApp(client, interaction.params.redirect_uri);
    if (!app.known && body.confirmed !== true) {
      return res.status(400).json({ code: 'CONFIRMATION_REQUIRED' });
    }
    if (!durations(config.maxDays, app.known).options.includes(body.days)) {
      return res.status(400).json({ code: 'INVALID_DAYS' });
    }
    const grantId = await accept(request, req.user, body.days);
    return send({
      login: { accountId: req.user.id, remember: false },
      consent: { grantId },
    });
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

module.exports = router;
