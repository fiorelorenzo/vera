/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code-access.md.
 *
 * GitHub on the head: a person signs in to the installation's App, an administrator creates it from a manifest, and a project's page
 * lists, links and unlinks its repositories. A proxy to the Settings service, which checks who may do what. The two callbacks are
 * GitHub's redirects: they carry no session, only a cookie this router set when the flow started, which ties the answer to the
 * browser that asked. Answers 404 where the installation has no Settings service.
 */
const express = require('express');
const { personLanguage, shouldUseSecureCookie } = require('@librechat/api');
const { githubAvailable, githubCall } = require('~/server/services/tenantGithubCalls');
const { requireJwtAuth } = require('~/server/middleware');

const router = express.Router();

const COOKIE_PATH = '/api/tenant/github';
const SIGN_IN = { cookie: 'vera_github', maxAge: 10 * 60_000 };
const APP = { cookie: 'vera_github_app', maxAge: 60 * 60_000 };
const PROJECT_ID = /^[0-9a-f]{24}$/;
const LINK_ID = /^[A-Za-z0-9_-]{8,40}$/;

const TEXT = {
  en: ['GitHub could not be connected. Go back to Vera and try again.', 'Back to Vera'],
  it: ['Non è stato possibile collegare GitHub. Torna a Vera e riprova.', 'Torna a Vera'],
};

const cookieOptions = () => ({
  httpOnly: true,
  secure: shouldUseSecureCookie(),
  // Lax: GitHub's redirect is a top-level navigation from another site, which must carry it.
  sameSite: 'lax',
  path: COOKIE_PATH,
});

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!githubAvailable()) {
    return res.status(404).json({ code: 'not_found' });
  }
  return next();
});

/** GitHub's redirect back, handed on with the binding of this browser; then back to where the flow started. */
const callback = (flow, path) => async (req, res) => {
  const { state, code } = req.query;
  const answer = await githubCall(null, 'POST', path, {
    state,
    code,
    binding: req.cookies?.[flow.cookie],
  });
  if (answer.status === 200 && /^\/(?!\/)/.test(answer.body.returnTo ?? '')) {
    res.clearCookie(flow.cookie, cookieOptions());
    return res.redirect(answer.body.returnTo);
  }
  const lang = personLanguage(req.headers);
  const [message, back] = TEXT[lang] ?? TEXT.en;
  return res
    .status(answer.status === 200 ? 502 : answer.status)
    .type('html')
    .send(
      `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Vera</title><body style="font:16px system-ui,sans-serif;padding:24px"><p>${message}</p><p><a href="/">${back}</a></p></body></html>`,
    );
};

router.get('/callback', callback(SIGN_IN, '/v1/github/callback'));
router.get('/app/callback', callback(APP, '/v1/github/app/callback'));

router.use(requireJwtAuth, express.json({ limit: '4kb' }));

/** The service's answer as it gave it; its words are localised by the page from `code`. */
const relay = (res, { status, body }) => res.status(status).json(body);

/** Starts a flow that leaves for GitHub: the binding stays in this browser's cookie, never in the page. */
const start = (flow, path) => async (req, res) => {
  const answer = await githubCall(req.user, 'POST', path, req.body ?? {});
  if (answer.status !== 200) {
    return relay(res, answer);
  }
  const { binding, ...rest } = answer.body;
  res.cookie(flow.cookie, binding, { ...cookieOptions(), maxAge: flow.maxAge });
  return res.json(rest);
};

const get = (path) => async (req, res) => relay(res, await githubCall(req.user, 'GET', path));

router.get('/', get('/v1/github'));
router.post('/sign-in', start(SIGN_IN, '/v1/github/sign-in'));
router.delete('/sign-in', async (req, res) =>
  relay(res, await githubCall(req.user, 'DELETE', '/v1/github/sign-in')),
);
router.post('/app', start(APP, '/v1/github/app'));
router.get('/choices', get('/v1/github/choices'));

router.param('projectId', (_req, res, next, id) =>
  PROJECT_ID.test(id) ? next() : res.status(404).json({ code: 'not_found' }),
);

router.get('/projects/:projectId', async (req, res) =>
  relay(res, await githubCall(req.user, 'GET', `/v1/repositories?project=${req.params.projectId}`)),
);

router.post('/projects/:projectId', async (req, res) => {
  const { repositoryId, branch, folder } = req.body ?? {};
  return relay(
    res,
    await githubCall(req.user, 'POST', '/v1/repositories', {
      project: req.params.projectId,
      repositoryId,
      branch,
      folder,
    }),
  );
});

router.delete('/projects/:projectId/:linkId', async (req, res) => {
  const { projectId, linkId } = req.params;
  if (!LINK_ID.test(linkId)) {
    return res.status(404).json({ code: 'not_found' });
  }
  return relay(
    res,
    await githubCall(req.user, 'DELETE', `/v1/repositories/${linkId}?project=${projectId}`),
  );
});

module.exports = router;
