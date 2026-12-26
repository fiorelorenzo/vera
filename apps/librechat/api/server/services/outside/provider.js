/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Sign-in".
 *
 * The authorization server apps sign in through: `oidc-provider` (pinned exactly, its support for Client ID Metadata Documents is
 * experimental), with the head's own sign-in in front of it. It has no login, no session and no user store of its own.
 */
const { logger } = require('@librechat/data-schemas');
const { SCOPE } = require('./config');
const { createAdapter, loadKeys } = require('./store');
const { createGuardedFetch } = require('./guardedFetch');
const { KNOWN, redirectAllowed } = require('./apps');
const access = require('./access');

const ACCESS_TOKEN_SECONDS = 10 * 60;
const CODE_SECONDS = 60;
const INTERACTION_SECONDS = 10 * 60;
/** What a request to authorize may name. */
const SCOPES = new Set([SCOPE, 'openid', 'offline_access']);
/** A description of an app is a few hundred bytes; a set of its keys, a few KB. */
const FETCH_LIMITS = {
  'client_id metadata document': 5 * 1024,
  jwks_uri: 16 * 1024,
  sector_identifier_uri: 5 * 1024,
};

/** Seconds left of the access the request is under, so that nothing issued outlives it. */
function left(ctx, most) {
  const until = ctx?.oidc?.entities?.Grant?.exp;
  const remaining = until ? until - Math.floor(Date.now() / 1000) : most;
  return Math.max(1, Math.min(most, remaining));
}

/**
 * @param {ReturnType<typeof import('./config').outsideConfig>} config
 * @param {{ fetch?: (url: string, options?: object) => Promise<Response> }} [deps] what a spec replaces
 */
async function buildProvider(
  config,
  { fetch = createGuardedFetch({ isOurs: (url) => KNOWN.has(url) }) } = {},
) {
  const { Provider, errors } = require('oidc-provider');
  const keys = await loadKeys();
  const needsResource = () => {
    throw new errors.InvalidTarget(`resource must be ${config.resource}`);
  };

  const provider = new Provider(config.issuer, {
    adapter: createAdapter({
      InvalidGrant: errors.InvalidGrant,
      onReuse: (grantId) => access.end(grantId, 'reuse'),
    }),
    jwks: keys.jwks,
    cookies: {
      keys: keys.cookieKeys,
      /**
       * Over https the cookie of a waiting request is `__Host-`: no other name of the domain can plant one, and so have the person
       * answer a request somebody else started. It is then one per browser, with `Path=/`.
       */
      ...(config.origin.startsWith('https:') && {
        names: { interaction: '__Host-vera_outside' },
        short: { path: '/', secure: true },
      }),
    },
    claims: { openid: ['sub'] },
    clientAuthMethods: ['none'],
    responseTypes: ['code'],
    allowOmittingSingleRegisteredRedirectUri: false,
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      registration: { enabled: false },
      revocation: {
        enabled: true,
        allowedPolicy: (_ctx, client, token) => token.clientId === client.clientId,
      },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        /** Asked on every use of an app's description, cached or not, so a bad return address is refused before anything else. */
        allowClient: (ctx) => {
          const uri = ctx?.oidc?.params?.redirect_uri;
          return uri === undefined || redirectAllowed(uri);
        },
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: needsResource,
        useGrantedResource: needsResource,
        getResourceServerInfo: (_ctx, resource) => {
          if (resource !== config.resource) {
            needsResource();
          }
          return { scope: SCOPE, audience: config.resource, accessTokenFormat: 'opaque' };
        },
      },
    },
    ttl: {
      AccessToken: (ctx) => left(ctx, ACCESS_TOKEN_SECONDS),
      AuthorizationCode: CODE_SECONDS,
      IdToken: ACCESS_TOKEN_SECONDS,
      Interaction: INTERACTION_SECONDS,
      Session: INTERACTION_SECONDS,
      /** Rotation never extends it: it ends with the access. */
      RefreshToken: (ctx) => left(ctx, config.maxDays * 24 * 60 * 60),
    },
    /** A token is the person's only while they may still let apps in and the access behind it holds. */
    findAccount: async (ctx, sub, token) => {
      const person = await access.personFor(sub);
      if (!person) {
        return undefined;
      }
      if (token?.grantId && !(await access.activeAccess(token.grantId, person, token.clientId))) {
        return undefined;
      }
      return { accountId: sub, claims: () => ({ sub }) };
    },
    /** Only the grant made by the answer to this very request: nothing earlier is ever reused, so every request asks. */
    loadExistingGrant: (ctx) => {
      const grantId = ctx.oidc.result?.consent?.grantId;
      return grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined;
    },
    interactions: { url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    expiresWithSession: () => false,
    /** An app's description is the one thing fetched for it: nothing it points at. */
    sectorIdentifierUriValidate: () => false,
    fetch,
    fetchResponseBodyLimits: FETCH_LIMITS,
    /** A request refused before there is anywhere to return to: the reason in words, with nothing to load or run. */
    renderError: (ctx, out) => {
      /* A refusal kept here may still carry the redirect's status (`prompt=none`), which with no address says nothing. */
      ctx.status = ctx.status >= 400 ? ctx.status : 400;
      ctx.type = 'text/plain; charset=utf-8';
      ctx.body = `This sign-in request was refused: ${out.error_description ?? out.error}`;
    },
  });
  /** Behind the installation's proxy, which is the one the head trusts. */
  provider.proxy = true;

  provider.use(async (ctx, next) => {
    if (ctx.path === '/auth') {
      /* Read from the address alone, so that what a request asks for is judged before anything is made of it. */
      if (ctx.method !== 'GET') {
        ctx.status = 405;
        return;
      }
      const asked = String(ctx.query.scope ?? '')
        .split(' ')
        .filter(Boolean);
      if (asked.some((scope) => !SCOPES.has(scope))) {
        ctx.status = 400;
        ctx.type = 'text/plain; charset=utf-8';
        ctx.body = 'This sign-in request was refused: invalid_scope';
        return;
      }
      /* An app need not name a scope (RFC 6749 §3.3): what it is let in for is `/mcp` either way. */
      ctx.query = { ...ctx.query, scope: [...new Set([...asked, SCOPE])].join(' ') };
    }
    await next();
    if (ctx.body?.scopes_supported && !ctx.body.scopes_supported.includes(SCOPE)) {
      ctx.body = { ...ctx.body, scopes_supported: [...ctx.body.scopes_supported, SCOPE] };
    }
    /* The access is given now that its code is made, never at the person's answer alone. */
    const grantId = ctx.oidc?.entities?.AuthorizationCode?.grantId;
    if (grantId && ctx.oidc.route === 'resume') {
      await access.issued(grantId);
    }
  });

  /* A refresh token that holds nothing any more may be a closed app's. */
  provider.on('grant.error', (ctx) => {
    access.retried(ctx.oidc?.params?.refresh_token);
  });

  provider.on('grant.revoked', (ctx, grantId) => {
    const reason = ctx.oidc.route === 'revocation' ? 'app' : 'reuse';
    access
      .end(grantId, reason)
      .catch((error) =>
        logger.error(`[outside] could not record the end of an access: ${error?.message}`),
      );
  });
  /**
   * A request refused before the person saw anything is answered here when the app is one Vera does not know: anybody can write an
   * app, so a redirect with no question would send a browser wherever a stranger chose (RFC 9700 §4.11.2). Once the person answered
   * (`resume`), the app is told as the protocol says. The library reads `allow_redirect` after raising the event.
   */
  const answerHere = (ctx, error) => {
    const client = ctx.oidc?.client;
    if (ctx.oidc?.route === 'authorization' && client && !KNOWN.has(client.clientId)) {
      error.allow_redirect = false;
    }
  };
  provider.on('authorization.error', answerHere);
  provider.on('server_error', (ctx, error) => {
    answerHere(ctx, error);
    logger.error(`[outside] ${error?.stack ?? error}`);
  });

  return provider;
}

let built = { config: null, provider: null };

/** The installation's one authorization server, built at its first use. A failed build is tried again at the next. */
function providerFor(config) {
  if (built.config !== config) {
    const provider = buildProvider(config);
    built = { config, provider };
    provider.catch(() => {
      built = { config: null, provider: null };
    });
  }
  return built.provider;
}

module.exports = { buildProvider, providerFor, ACCESS_TOKEN_SECONDS };
