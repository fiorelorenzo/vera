/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code.md, "Setting it up from Settings".
 *
 * The head's half of connecting Vera's app in Linear and of the checks Settings, Code shows, for an administrator. The trip to Linear is held
 * by the code service; this gives the browser the value that ties the trip to it (an HttpOnly cookie only these routes receive). Linear sends
 * the browser back to `/linear/callback`, which holds no session and decides nothing: it hands the answer to the Settings page in the address's
 * fragment, and the page, signed in, asks `/linear/finish`.
 */
const crypto = require('node:crypto');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { getBasePath, shouldUseSecureCookie } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { can } = require('~/server/services/tenantAccess');

const TIMEOUT_MS = 30_000;
const COOKIE = 'vera_code_linear';
const COOKIE_PATH = `${getBasePath()}/api/tenant/code/linear`;
const TRIP_MS = 10 * 60_000;
const INSTALLATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** What an answer of Linear is made of; anything else is not passed on. */
const ANSWER = {
  state: /^[0-9a-f]{48}$/,
  code: /^[A-Za-z0-9._~-]{1,512}$/,
  error: /^[a-z_]{1,64}$/,
};

const router = express.Router();

const cookieOptions = () => ({
  httpOnly: true,
  secure: shouldUseSecureCookie(),
  sameSite: 'lax',
  path: COOKIE_PATH,
});

const answerOf = (given) =>
  Object.fromEntries(
    Object.entries(ANSWER)
      .filter(([name, shape]) => typeof given?.[name] === 'string' && shape.test(given[name]))
      .map(([name]) => [name, given[name]]),
  );

router.get('/linear/callback', (req, res) => {
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
  const answer = new URLSearchParams(answerOf(req.query));
  res.redirect(302, `${getBasePath()}/settings?area=code#linear?${answer}`);
});

const administers = (req, res, next) =>
  ['settings.write', 'credentials.write', 'users.manage'].every((capability) =>
    can(req.user, capability),
  )
    ? next()
    : res.status(403).json({ code: 'FORBIDDEN' });

const admin = [requireJwtAuth, administers, express.json({ limit: '4kb' })];

/** Asks the code service `op` for the signed-in administrator; its status and body are answered as they are. */
async function ask(req, res, op, fields) {
  res.set('Cache-Control', 'no-store');
  const url = (process.env.TENANT_CODE_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.CODE_SERVICE_KEY ?? '').trim();
  if (url === '' || key === '') {
    return res.status(404).json({ code: 'CODE_NOT_CONFIGURED' });
  }
  try {
    const answer = await fetch(`${url}/head/setup/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...fields, email: req.user.email }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.status(answer.status).json(await answer.json());
  } catch (error) {
    logger.error(`[tenantCodeSetup] the code service could not be asked: ${error.message}`);
    return res.status(502).json({ code: 'CODE_UNAVAILABLE' });
  }
}

router.post('/linear/start', admin, (req, res) => {
  const installation = req.body?.installation;
  if (typeof installation !== 'string' || !INSTALLATION.test(installation)) {
    return res.status(400).json({ code: 'INVALID' });
  }
  const binding = crypto.randomBytes(32).toString('hex');
  res.cookie(COOKIE, binding, { ...cookieOptions(), maxAge: TRIP_MS });
  return ask(req, res, 'linear/start', { installation, binding, host: req.hostname });
});

router.post('/linear/finish', admin, (req, res) => {
  const binding = req.cookies?.[COOKIE] ?? '';
  res.clearCookie(COOKIE, cookieOptions());
  return ask(req, res, 'linear/finish', { ...answerOf(req.body), binding });
});

router.get('/checks', admin, (req, res) => ask(req, res, 'checks', {}));

module.exports = router;
