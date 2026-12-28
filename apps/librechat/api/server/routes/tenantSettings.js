/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The Settings area's server half: a proxy to the host's Settings service (`TENANT_SETTINGS_URL`, loopback,
 * `docs/develop/servers/settings.md`). The head holds no capability logic and writes no host file: it says WHO is asking, with the
 * signed identity of the signed-in person (`tenantIdentity.js`, audience `settings`), and the service decides what that
 * person may see and change. Every endpoint is behind the deployment's own session auth (`requireJwtAuth`) and answers 404
 * unless `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` are both set, read per request.
 *
 * Only the routes in `ROUTES` are forwarded, by method and exact shape; anything else is the app's 404. The person's own
 * `Authorization` and cookies are never forwarded: the service sees the bearer it shares with this process and the identity.
 * The response status and JSON body pass through; other response headers are dropped and the answer is `no-store`. The one
 * exception is `GET /image` (a picture of the brand folder): the service's `X-Content-Type-Options`,
 * `Content-Security-Policy` and `Content-Disposition` for it are passed on, so the picture stays inert wherever it is shown.
 *
 * The one thing the head adds to a request is `x-vera-files`, how many files each store holds (`tenantFileCounts.js`), which the service cannot count and
 * needs before it lets where they are kept change.
 *
 * What is proxied (the exact shapes are `ROUTES` below; `docs/develop/servers/settings.md`, "API", has what each does): the state, schema,
 * tools, a prompt or legal file and a brand image (reads); how people sign in and the owner's test of it; changes, undo, history, the audit trail and jobs (with a job's retry);
 * credentials (set, remove); the browser profiles and their cookie import; the connector and model
 * tests, the model refresh, plan list and catalog; the connector wizards' catalog of supported connectors, probe by address, default proposal for a
 * connector's tools and classification of a custom connector's tools; the owner's
 * backups; the linked accounts: the list, the Telegram key, and a link's start, read, answer and cancel; and the Google accounts
 * of a compose installation: the list, the client file (put once, removed on cancel), and a sign-in's start, read, pasted address and cancel.
 * The Access views (`/access`, who held which key and when) and the standing approvals (`/lease-approvals`, and one's withdrawal), for any signed-in person: the service shows each person their own and,
 * to whoever reads settings, every key they may see.
 * Logos of a connector, of a catalog connector and of a browser profile's site are served by their own GET routes below. The Connections page's routes (`/connections`: a person's own
 * connectors, sign-ins and browsers, their one change, its job and undo) are forwarded for any signed-in person whose role sees the `connections` section (`requireSection`); the service
 * decides what that person may do. A connector's last check is recorded by the head's own route only (`tenantConnectorCheck.js`, to the service's `/v1/connections/checks/<name>`), never through this proxy.
 */
const express = require('express');
const { logger, installationWork } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { requireSection } = require('~/server/services/tenantAccess');
const { sendLogo } = require('~/server/services/tenantLogo');
const {
  settingsUpstream: upstream,
  bindSignInTest,
} = require('~/server/services/tenantSignInTest');
const { countFiles } = require('~/server/services/tenantFileCounts');
const { forgetLiveFace } = require('~/server/services/tenantFace');

const router = express.Router();

const AUDIENCE = 'settings';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** A logo may take the service a handshake and two fetches (its own 12 seconds); the page draws a letter mark meanwhile. */
const LOGO_TIMEOUT_MS = 20_000;
const ID = '([0-9a-zA-Z-]{7,64})';
const REF = '([A-Za-z][A-Za-z0-9_.-]{0,63})';
/** A connector's name in a path (`SERVER_NAME` below, as a capture). */
const SERVER = '([A-Za-z0-9][A-Za-z0-9._-]{0,63})';
const PROFILE = '([a-z][a-z0-9-]{1,31})';
const FLOW = '([0-9a-f]{24})';
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROFILE_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const SITE_HOST = /^[a-z0-9.-]{4,253}$/;
/** A catalog connector's id (`src/services/settings/connector-catalog`): lower case, digits and hyphens. */
const CATALOG_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** The service's whole surface, by method and path. A capture is the one path segment. */
const ROUTES = [
  ['GET', /^\/state$/],
  ['GET', /^\/schema$/],
  ['GET', /^\/file$/],
  ['GET', /^\/image$/],
  ['GET', /^\/tools$/],
  // How people sign in, and the owner's test of it (the answer of the provider comes back on the sign-in's own callback, `tenantSignInTest.js`, not here).
  // Setting up Vera Code (`code-setup.mjs`): an administrator's, judged by the service.
  ['POST', /^\/code\/(?:linear|github-app|github-sign-in|reading|voices)$/],
  ['POST', /^\/code\/projects\/[a-z0-9][a-z0-9-]{0,40}\/token$/],
  ['GET', /^\/sign-in$/],
  ['POST', /^\/sign-in\/test$/],
  ['GET', /^\/sign-in\/test\/[0-9a-f]{24}$/],
  ['POST', /^\/changes$/],
  // Where the files are kept and the test of a bucket or container (the service answers the test to the owner alone).
  ['GET', /^\/storage$/],
  ['POST', /^\/storage\/test$/],
  ['PUT', new RegExp(`^/credentials/${REF}$`)],
  ['DELETE', new RegExp(`^/credentials/${REF}$`)],
  ['POST', /^\/undo$/],
  ['GET', /^\/history$/],
  ['GET', new RegExp(`^/history/${ID}$`)],
  ['GET', /^\/audit$/],
  ['GET', /^\/jobs$/],
  ['GET', new RegExp(`^/jobs/${ID}$`)],
  ['POST', new RegExp(`^/jobs/${ID}/retry$`)],
  ['GET', /^\/browsers$/],
  ['POST', /^\/browsers$/],
  // A profile's display name: `{ label }`; the id never changes.
  ['PATCH', new RegExp(`^/browsers/${PROFILE}$`)],
  ['DELETE', new RegExp(`^/browsers/${PROFILE}$`)],
  ['POST', new RegExp(`^/browsers/${PROFILE}/cookies/preview$`)],
  ['POST', new RegExp(`^/browsers/${PROFILE}/cookies$`)],
  // A profile's sign-ins read now, and a site the person says they are signed in to (the browser wizard's Check step).
  ['POST', new RegExp(`^/browsers/${PROFILE}/accounts$`)],
  ['POST', new RegExp(`^/browsers/${PROFILE}/accounts/confirm$`)],
  // The Connections page. The service answers for whoever is signed in; the section gate below is the head's own rule for what the rail shows.
  ['GET', /^\/connections$/],
  ['GET', /^\/connections\/browsers$/],
  ['POST', /^\/connections\/changes$/],
  ['POST', /^\/connections\/undo$/],
  ['GET', new RegExp(`^/connections/jobs/${ID}$`)],
  ['POST', /^\/connectors\/test$/],
  ['POST', /^\/models\/test$/],
  // The catalog of supported connectors, the probe of a connector by its address, what a connector's tools would do by default, and
  // the classification of a custom connector's tools. The last check of a connector is NOT here: only the head's own check route records it, with the signed identity.
  ['POST', /^\/connectors\/proposal$/],
  ['GET', /^\/connectors\/catalog$/],
  ['POST', /^\/connectors\/discover$/],
  ['POST', new RegExp(`^/connectors/${SERVER}/classify$`)],
  ['POST', new RegExp(`^/connectors/${SERVER}/seen$`)],
  ['POST', new RegExp(`^/connectors/${SERVER}/accept$`)],
  ['POST', /^\/models\/refresh$/],
  ['POST', /^\/models\/plan$/],
  ['POST', /^\/models\/catalog$/],
  // Who held which key and when (the Access views), and the standing approvals a person gave for a key that asks first, with the one to take one back. The service decides whose rows
  // and approvals the person sees (their own, and every key they may see for whoever reads settings); a value is nowhere in them.
  ['GET', /^\/access$/],
  ['GET', /^\/lease-approvals$/],
  ['POST', /^\/lease-approvals\/(ap_[0-9a-f]{24})\/withdraw$/],
  // The last result of the installation's own check (read only).
  ['GET', /^\/health$/],
  // The owner's backups of the whole installation (the service answers 403 to anyone else).
  ['GET', /^\/backups$/],
  ['POST', /^\/backups\/run$/],
  ['PUT', /^\/backups\/settings$/],
  ['GET', /^\/backups\/key$/],
  // updating this installation in place and going back (the service answers 403 to anyone but an administrator).
  ['GET', /^\/updates$/],
  ['POST', /^\/updates\/check$/],
  ['POST', /^\/updates\/run$/],
  ['POST', /^\/updates\/rollback$/],
  // A person's own WhatsApp and Telegram, added, linked (the flow id is 24 lowercase hex characters) and removed.
  ['GET', /^\/linked-accounts$/],
  ['POST', /^\/linked-accounts\/accounts$/],
  ['DELETE', new RegExp(`^/linked-accounts/accounts/${SERVER}$`)],
  ['PUT', /^\/linked-accounts\/telegram\/key$/],
  ['POST', /^\/linked-accounts\/flows$/],
  ['GET', new RegExp(`^/linked-accounts/flows/${FLOW}$`)],
  ['DELETE', new RegExp(`^/linked-accounts/flows/${FLOW}$`)],
  ['POST', new RegExp(`^/linked-accounts/flows/${FLOW}/input$`)],
  // A Google account added from the catalog. The client file is in the body of the PUT only; a sign-in flow id is 24 lowercase hex characters.
  ['GET', /^\/google-accounts$/],
  ['PUT', /^\/google-accounts\/client$/],
  ['DELETE', new RegExp(`^/google-accounts/client/${SERVER}$`)],
  ['POST', /^\/google-accounts\/sign-ins$/],
  ['GET', new RegExp(`^/google-accounts/sign-ins/${FLOW}$`)],
  ['DELETE', new RegExp(`^/google-accounts/sign-ins/${FLOW}$`)],
  ['POST', new RegExp(`^/google-accounts/sign-ins/${FLOW}/address$`)],
];
/** The query names the service reads (numbers, `fresh` of the GitHub picker, and `path` of a prompt, legal or brand file); any other is dropped. */
const QUERY_NAMES = ['limit', 'skip', 'before', 'fresh'];
/** What narrows the Access view and the approvals list, each by the shape the service accepts. */
const FILTER_QUERY = {
  secret: /^[a-z][a-z0-9-]{0,62}$/,
  person: /^[^\s@]{1,64}@[^\s@]{1,190}$/,
  since: /^\d{4}-\d{2}-\d{2}(T[0-9:.]{1,16}Z)?$/,
  state: /^[a-z]{1,16}$/,
};

/**
 * The requests that can change where the files are kept, or ask about it: the service needs to know how many files each store holds. A credential is one of
 * them on its own, since a connection string names the account the files are in and may be kept under any name.
 */
const needsFileCounts = (req) =>
  req.path === '/storage' ||
  req.path === '/undo' ||
  (req.method === 'PUT' && req.path.startsWith('/credentials/')) ||
  (req.path === '/changes' &&
    ((Array.isArray(req.body?.ops) && req.body.ops.some((op) => op?.path?.[0] === 'storage')) ||
      (Array.isArray(req.body?.credentials) && req.body.credentials.length > 0)));

/** The requests that change the configuration, and so perhaps a voice's face: the head asks for the faces again after one. */
const changesConfig = (req) =>
  req.method === 'POST' && (req.path === '/changes' || req.path === '/undo');

/** What the service says about how a picture may be shown; passed on for `GET /image` and nothing else. */
const IMAGE_HEADERS = ['x-content-type-options', 'content-security-policy', 'content-disposition'];

const allowed = (method, path) => ROUTES.some(([m, re]) => m === method && re.test(path));

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (upstream() == null) {
    return res.status(404).json({ ok: false, code: 'not_found', message: 'not found' });
  }
  return next();
});

router.use(requireJwtAuth);
/** A role that lists no `connections` section is not shown the page, and its routes answer 403 as the neighbouring MCP routes do. */
router.use('/connections', requireSection('connections'));
router.use(express.json({ limit: MAX_BODY_BYTES }));

/**
 * The logos of a connector and of a site of a browser profile, as pictures. The service decides whose they are (the person's
 * signed identity) and answers 404 for any it will not give; the head only passes a picture on, as `sendLogo` says.
 */
async function logo(req, res, path) {
  const target = upstream();
  try {
    const response = await fetch(`${target.base}/v1${path}`, {
      headers: {
        authorization: `Bearer ${target.key}`,
        ...identityHeaders(req.user, { aud: AUDIENCE }),
      },
      signal: AbortSignal.timeout(LOGO_TIMEOUT_MS),
    });
    return await sendLogo(response, res);
  } catch (error) {
    logger.error(`[tenant/settings] a logo could not be fetched: ${error.message}`);
    return res.status(404).json({ error: 'no logo' });
  }
}

router.get('/logos/connector/:name', (req, res) => {
  if (!SERVER_NAME.test(req.params.name)) {
    return res.status(404).json({ error: 'no logo' });
  }
  return logo(req, res, `/logos/connector/${encodeURIComponent(req.params.name)}`);
});

/** The product's own logo of a catalog connector: the service's picture, passed on as the other logos are. */
router.get('/connectors/catalog/:id/logo', (req, res) => {
  if (!CATALOG_ID.test(req.params.id)) {
    return res.status(404).json({ error: 'no logo' });
  }
  return logo(req, res, `/connectors/catalog/${req.params.id}/logo`);
});

router.get('/logos/site/:profile/:host', (req, res) => {
  const { profile, host } = req.params;
  if (!PROFILE_NAME.test(profile) || !SITE_HOST.test(host)) {
    return res.status(404).json({ error: 'no logo' });
  }
  return logo(req, res, `/logos/site/${profile}/${host}`);
});

/** Whether any value of `body` is exactly one of these addresses. */
const names = (body, addresses) => {
  if (typeof body === 'string') {
    return addresses.has(body.trim().toLowerCase());
  }
  return (
    body !== null &&
    typeof body === 'object' &&
    Object.values(body).some((each) => names(each, addresses))
  );
};

/** An address being erased is not added to the configuration again until that is over (`tenantErasure.js`). */
router.use(async (req, res, next) => {
  if ((req.method !== 'POST' && req.method !== 'PUT') || !req.body) {
    return next();
  }
  try {
    const erasing = await require('~/server/services/tenantErasure').erasingAddresses();
    if (erasing.size > 0 && names(req.body, erasing)) {
      return res.status(409).json({
        ok: false,
        code: 'erasing',
        message:
          'This address is being erased. It can be added again once that is over, or once the erasure is cancelled.',
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
});

router.use(async (req, res) => {
  if (!allowed(req.method, req.path)) {
    return res.status(404).json({ ok: false, code: 'not_found', message: 'not found' });
  }
  const target = upstream();
  const query = new URLSearchParams();
  for (const name of QUERY_NAMES) {
    if (typeof req.query[name] === 'string' && /^\d{1,7}$/.test(req.query[name])) {
      query.set(name, req.query[name]);
    }
  }
  for (const [name, shape] of Object.entries(FILTER_QUERY)) {
    if (typeof req.query[name] === 'string' && shape.test(req.query[name])) {
      query.set(name, req.query[name]);
    }
  }
  if (
    typeof req.query.path === 'string' &&
    /^(prompts|legal|brand)\/[A-Za-z0-9._/-]{1,240}$/.test(req.query.path)
  ) {
    query.set('path', req.query.path);
  }
  const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
  try {
    const response = await fetch(
      `${target.base}/v1${req.path}${query.size > 0 ? `?${query.toString()}` : ''}`,
      {
        method: req.method,
        headers: {
          authorization: `Bearer ${target.key}`,
          ...identityHeaders(req.user, { aud: AUDIENCE }),
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
          ...(needsFileCounts(req)
            ? {
                'x-vera-files': JSON.stringify(
                  await installationWork('administration', countFiles),
                ),
              }
            : {}),
        },
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = {
        ok: false,
        code: 'bad_gateway',
        message: 'the Settings service answered something unreadable',
      };
    }
    // The value that ties a sign-in test to this browser goes into a cookie the callback receives, never to the page.
    if (req.path === '/sign-in/test' && typeof body?.binding === 'string') {
      bindSignInTest(res, body.binding);
      delete body.binding;
    }
    if (req.method === 'GET' && req.path === '/image') {
      for (const name of IMAGE_HEADERS) {
        const value = response.headers.get(name);
        if (value != null) {
          res.set(name, value);
        }
      }
    }
    if (response.ok && changesConfig(req)) {
      forgetLiveFace();
    }
    return res.status(response.status).json(body);
  } catch (error) {
    logger.error(`[tenant/settings] the Settings service is unreachable: ${error.message}`);
    return res
      .status(502)
      .json({ ok: false, code: 'unreachable', message: 'the Settings service is not answering' });
  }
});

module.exports = router;
