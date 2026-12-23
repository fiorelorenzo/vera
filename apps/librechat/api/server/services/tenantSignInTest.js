/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The head's half of the owner's test of company sign-in (Settings, Sign-in; `src/services/settings/sign-in.mjs`). The test runs on the sign-in's one registered
 * redirect address with a `state` marked `vera-test.`. This process holds nothing of it: when a test is started it gives the browser the value that ties the
 * test to it (an HttpOnly cookie only the callback receives), and when the provider sends the browser back it hands the answer and that value to the Settings
 * service. A marked state never reaches the sign-in strategy, so a test signs nobody in and makes no account or session.
 */
const { logger } = require('@librechat/data-schemas');
const { personLanguage, shouldUseSecureCookie } = require('@librechat/api');

const COOKIE = 'vera_signin_test';
const STATE_PREFIX = 'vera-test.';
const COOKIE_PATH = '/oauth/openid/callback';
const WAITING_MS = 5 * 60_000;
const TIMEOUT_MS = 30_000;

/** The Settings service, read per request: the deployment's env, and a test flips it. */
function settingsUpstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

const cookieOptions = () => ({
  httpOnly: true,
  secure: shouldUseSecureCookie(),
  // Lax: the provider's redirect is a top-level navigation from another site, which must carry it.
  sameSite: 'lax',
  path: COOKIE_PATH,
});

/** Ties a started test to this browser. */
function bindSignInTest(res, binding) {
  res.cookie(COOKIE, binding, { ...cookieOptions(), maxAge: WAITING_MS });
}

const TEXT = {
  en: {
    limited: 'Too many answers from this address. Close this window and test again later.',
    done: 'The test is over. Close this window: Settings shows what the provider said.',
    refused:
      'This answer does not belong to a test started in this browser. Close this window and test again from Settings.',
  },
  it: {
    limited: 'Troppe risposte da questo indirizzo. Chiudi la finestra e riprova più tardi.',
    done: 'La prova è finita. Chiudi questa finestra: in Impostazioni c’è cosa ha risposto il provider.',
    refused:
      'Questa risposta non appartiene a una prova avviata in questo browser. Chiudi la finestra e riprova da Impostazioni.',
  },
};

function answer(req, res, status, key) {
  const lang = personLanguage(req.headers);
  res
    .status(status)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(
      `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Vera</title><body style="font:16px system-ui,sans-serif;padding:24px"><p>${TEXT[lang][key]}</p><script>window.close()</script></body></html>`,
    );
}

/** Whether a callback's state is a test's. */
const isSignInTest = (req) =>
  typeof req.query.state === 'string' && req.query.state.startsWith(STATE_PREFIX);

/** What the limiter of the test callbacks answers: a page, since the provider's redirect is a navigation. */
const refuseTooMany = (req, res) => answer(req, res, 429, 'limited');

/** The sign-in callback, when its state is a test's: handed to the Settings service and answered here. Every other callback goes on to the sign-in. */
async function signInTestCallback(req, res, next) {
  if (!isSignInTest(req)) {
    return next();
  }
  const { state, code, error, iss } = req.query;
  const target = settingsUpstream();
  if (target == null) {
    return answer(req, res, 404, 'refused');
  }
  try {
    const response = await fetch(`${target.base}/v1/sign-in/callback`, {
      method: 'POST',
      headers: { authorization: `Bearer ${target.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state, code, error, iss, binding: req.cookies?.[COOKIE] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      return answer(req, res, response.status, 'refused');
    }
    res.clearCookie(COOKIE, cookieOptions());
    return answer(req, res, 200, 'done');
  } catch (err) {
    logger.error(`[tenant/sign-in-test] the Settings service is unreachable: ${err.message}`);
    return answer(req, res, 502, 'refused');
  }
}

module.exports = {
  settingsUpstream,
  bindSignInTest,
  isSignInTest,
  refuseTooMany,
  signInTestCallback,
};
