/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md.
 *
 * What an app outside Vera calls, with no session of the head: the sign-in's metadata and endpoints, and `/mcp`. Mounted before the
 * body parsers, since the authorization server reads its own bodies. With `features.outside` off every one of these paths answers
 * 404, as the request screen's do (`outsideConsent.js`, behind the guest gate like every route of a session).
 *
 *   GET  /.well-known/oauth-protected-resource/mcp            what `/mcp` is and who signs in to it (RFC 9728)
 *   GET  /.well-known/oauth-authorization-server/oauth        the sign-in's metadata (RFC 8414), and under `openid-configuration`
 *   GET  /oauth/auth...   POST /oauth/token...   GET /oauth/jwks      the authorization server
 *   POST /mcp                                                 who is signed in; the person's functions are not served yet
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { logger } = require('@librechat/data-schemas');
const { limiterCache, removePorts } = require('@librechat/api');
const { outsideConfig, SCOPE } = require('~/server/services/outside/config');
const { providerFor } = require('~/server/services/outside/provider');
const access = require('~/server/services/outside/access');

const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/mcp';
const SERVER_METADATA = [
  '/.well-known/oauth-authorization-server/oauth',
  '/.well-known/openid-configuration/oauth',
];
/** The authorization server's own paths under `/oauth`; the rest of `/oauth` is the head's sign-in and its pages. */
const SERVER_PATHS = /^\/(?:auth|token|jwks|\.well-known)(?:[/?]|$)/;
/** Every path that does not exist while the feature is off. */
const PATHS = [
  '/mcp',
  RESOURCE_METADATA,
  ...SERVER_METADATA,
  '/oauth/auth',
  '/oauth/token',
  '/oauth/jwks',
  '/oauth/.well-known',
];

const WINDOW_MS = 10 * 60 * 1000;
const limiter = (name, max) =>
  rateLimit({
    windowMs: WINDOW_MS,
    max,
    keyGenerator: removePorts,
    store: limiterCache(name),
    handler: (_req, res) => res.status(429).json({ error: 'temporarily_unavailable' }),
  });

const router = express.Router();

router.use(PATHS, (_req, res, next) => (outsideConfig() ? next() : res.status(404).end()));

/** A request to authorize is anybody's, and may make the head fetch an app's description: a browser needs a handful. */
router.use('/oauth/auth', limiter('outside_authorize_limiter', 60));
/** An app's own servers call this for all its users, and short tokens are renewed often. */
router.use('/oauth/token', limiter('outside_token_limiter', 600));

/** Runs the authorization server on a request whose URL is relative to `/oauth`. */
async function serve(req, res, next) {
  try {
    const config = outsideConfig();
    /* The installation's address is https, so that is how the browser came, whatever hops followed: a `Secure` cookie needs it. */
    if (config.origin.startsWith('https:')) {
      req.headers['x-forwarded-proto'] = 'https';
    }
    const provider = await providerFor(config);
    provider.callback()(req, res);
  } catch (error) {
    next(error);
  }
}

router.use('/oauth', (req, res, next) =>
  SERVER_PATHS.test(req.url) ? serve(req, res, next) : next(),
);

/** RFC 8414 puts the metadata of an issuer that has a path ahead of that path: served as the server's own. */
router.get(SERVER_METADATA, (req, res, next) => {
  req.originalUrl = '/oauth/.well-known/openid-configuration';
  req.url = '/.well-known/openid-configuration';
  req.baseUrl = '/oauth';
  serve(req, res, next);
});

router.get(RESOURCE_METADATA, (_req, res) => {
  const config = outsideConfig();
  res.json({
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
  });
});

/** The person a bearer token stands for at this moment, or null. Every part of it is checked at every call. */
async function signedIn(config, header) {
  const value = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(header ?? '')?.[1];
  if (!value) {
    return null;
  }
  const provider = await providerFor(config);
  const token = await provider.AccessToken.find(value);
  if (!token || token.isExpired || token.aud !== config.resource || !token.grantId) {
    return null;
  }
  if (!(await provider.Grant.find(token.grantId))) {
    return null;
  }
  const person = await access.personFor(token.accountId);
  if (!person || !(await access.activeAccess(token.grantId, person, token.clientId))) {
    return null;
  }
  return person;
}

router.all(
  '/mcp',
  async (req, res, next) => {
    const config = outsideConfig();
    /** DNS rebinding: a browser names the page that calls, and only this installation's own is one of ours. */
    if (req.headers.origin !== undefined && req.headers.origin !== config.origin) {
      return res.status(403).end();
    }
    try {
      req.outsidePerson = await signedIn(config, req.headers.authorization);
    } catch (error) {
      return next(error);
    }
    if (!req.outsidePerson) {
      res.set(
        'WWW-Authenticate',
        `Bearer resource_metadata="${config.resourceMetadata}", scope="${SCOPE}"`,
      );
      return res.status(401).end();
    }
    if (req.method !== 'POST') {
      return res.set('Allow', 'POST').status(405).end();
    }
    return next();
  },
  express.json({ limit: '64kb' }),
  async (req, res) => {
    const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
    const {
      StreamableHTTPServerTransport,
    } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const person = req.outsidePerson;
    const server = new McpServer({ name: 'vera', version: '1.0.0' });
    server.registerTool(
      'whoami',
      { description: 'Says who this app is signed in as in Vera.', inputSchema: {} },
      () => ({
        content: [{ type: 'text', text: `Signed in as ${person.name || person.username}.` }],
      }),
    );
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      /* A rejection nobody handles stops the head. */
      res.on('close', () =>
        server.close().catch((error) => logger.error(`[outside] /mcp: ${error?.message}`)),
      );
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error(`[outside] /mcp failed: ${error.message}`);
      if (!res.headersSent) {
        res.status(500).end();
      }
    }
  },
);

module.exports = router;
