/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The live browser panel's server half: a window onto what the agent's Chrome profiles have open, proxied from the
 * host's live browser service (`TENANT_BROWSER_LIVE_URL`, loopback) so the page never talks to it and never holds its
 * key. Every endpoint is behind the deployment's own session auth (`requireJwtAuth`) and answers 404 unless
 * `TENANT_BROWSER_PANEL=true` (`features.browserPanel`), read per request:
 *
 *   GET  /api/tenant/browser/stream?pictures=0|1   SSE: the live service's `state` events, byte for byte, until
 *                                                  either side closes. `pictures=1` only while the panel is open.
 *   GET  /api/tenant/browser/activity              SSE: the live service's light `activity` events (per profile: runs, who holds it,
 *                                                  when its tabs last moved; no title, address, history or picture), for as long as
 *                                                  the head is open, panel or not.
 *   GET  /api/tenant/browser/picture/:profile/:tab the front tab's last picture (`image/jpeg`), never cached.
 *   POST /api/tenant/browser/handoff               the person's "take control": the same screen handoff the model's
 *                                                  `request_handoff` starts, through the escalation service's `/head/handoff`. The
 *                                                  screen itself is `routes/tenantScreen.js` (a ticket, then a WebSocket,
 *                                                  then "I am done"); a body with `withTicket: true` gets the screen's ticket in
 *                                                  the answer to a grant, the one the ticket route would have issued, so the
 *                                                  page does not ask a second time.
 *
 * Every call to the live service and to the escalation service carries the signed identity of the signed-in person:
 * the live service streams each viewer only the profiles they can reach, so nothing here is shared between users
 * (no per-process cache) and a session that cannot be signed is a 401.
 *
 * The live service is told apart from the open web by a shared key (`x-browser-gate-key`, the one the browser
 * guard already uses). The head is host-networked, so its loopback is the host's. Nothing here reads what a page
 * contains: the picture is passed through only when the service says it is a JPEG, and the state stream is not parsed.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { requestHandoff } = require('~/server/services/TenantEscalationClient');
const tickets = require('~/server/services/tenantScreenTickets');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { requireIdentity } = require('~/server/services/tenantIdentityGuard');
const { sendLogo } = require('~/server/services/tenantLogo');
const { relayStream } = require('~/server/services/tenantStreamRelay');

const router = express.Router();

/** The profile names the live service mounts (any mount name the service reports) and its CDP target ids. */
const PROFILE_NAME = /^[a-z0-9-]{1,40}$/;
const TAB_ID = /^[A-F0-9]{32}$/;
/** The name a handoff is asked for: the host's own profile name, not the mount's. */
const HANDOFF_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The page a person's handoff opens on: a web address only (the escalation service refuses anything else again). */
const HANDOFF_PAGE = /^https?:\/\/[^\s]{1,2000}$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SITE_HOST = /^[a-z0-9.-]{4,253}$/;

/** A picture is a screenshot of one tab: far under this. Anything larger is not what the service sends. */
const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
const PICTURE_TIMEOUT_MS = 10_000;
/** A site's logo may take the service a page and two icons to fetch (its own 12 seconds). */
const LOGO_TIMEOUT_MS = 20_000;

/** Read per request: the switch is the deployment's env, and a test flips it. */
const enabled = () => process.env.TENANT_BROWSER_PANEL === 'true';

/** The live service's base address and the key it expects, or `null` when this deployment names neither. */
function upstream() {
  const base = (process.env.TENANT_BROWSER_LIVE_URL ?? '').trim().replace(/\/+$/, '');
  const key = process.env.BROWSER_GATE_KEY ?? '';
  return base === '' || key === '' ? null : { base, headers: { 'x-browser-gate-key': key } };
}

router.use((_req, res, next) => {
  if (!enabled()) {
    return res.status(404).json({ error: 'not found' });
  }
  return next();
});

/**
 * The live service's server-sent events, relayed as they come: `path` names the stream there (`/live/stream?pictures=0|1`, the
 * panel's, or `/live/activity`, the light feed the head keeps open whenever it is open).
 */
const relayLive = (path) =>
  relayStream({
    what: 'the live browser service',
    label: '[tenant/browser]',
    open: async (req, signal) => {
      const target = upstream();
      return target == null
        ? null
        : fetch(`${target.base}${path(req)}`, {
            headers: {
              ...target.headers,
              ...identityHeaders(req.user, { aud: 'browser-live' }),
              accept: 'text/event-stream',
            },
            signal,
          });
    },
  });

const picturesFlag = (req, res, next) =>
  req.query.pictures === '0' || req.query.pictures === '1'
    ? next()
    : res.status(400).json({ error: 'pictures must be 0 or 1' });

router.get(
  '/stream',
  requireJwtAuth,
  requireIdentity('browser-live'),
  picturesFlag,
  relayLive((req) => `/live/stream?pictures=${req.query.pictures}`),
);

router.get(
  '/activity',
  requireJwtAuth,
  requireIdentity('browser-live'),
  relayLive(() => '/live/activity'),
);

router.get(
  '/picture/:profile/:tab',
  requireJwtAuth,
  requireIdentity('browser-live'),
  async (req, res) => {
    const { profile, tab } = req.params;
    if (!PROFILE_NAME.test(profile) || !TAB_ID.test(tab)) {
      return res.status(400).json({ error: 'malformed profile or tab' });
    }
    const target = upstream();
    if (target == null) {
      return res.status(502).json({ error: 'the live browser service is not configured' });
    }
    let response;
    try {
      response = await fetch(`${target.base}/live/picture/${profile}/${tab}`, {
        headers: { ...target.headers, ...identityHeaders(req.user, { aud: 'browser-live' }) },
        signal: AbortSignal.timeout(PICTURE_TIMEOUT_MS),
      });
    } catch (error) {
      logger.error('[tenant/browser] the live picture is unreachable', error);
      return res.status(502).json({ error: 'the live browser service is unreachable' });
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return res.status(404).json({ error: 'no picture' });
    }
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!response.ok || type !== 'image/jpeg') {
      await response.body?.cancel();
      logger.error(`[tenant/browser] the live picture answered ${response.status} (${type})`);
      return res.status(502).json({ error: 'the live browser service did not send a picture' });
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_PICTURE_BYTES) {
      return res.status(502).json({ error: 'the live browser service did not send a picture' });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(bytes);
  },
);

/**
 * The logo of a site one of the person's profiles has open or has just been to. The live service decides (their profile, a site that
 * profile shows, never a page the panel will not describe) and answers 404 for anything else; the head passes the picture on, as `sendLogo` says.
 */
router.get(
  '/logo/:profile/:host',
  requireJwtAuth,
  requireIdentity('browser-live'),
  async (req, res) => {
    const { profile, host } = req.params;
    if (!PROFILE_NAME.test(profile) || !SITE_HOST.test(host)) {
      return res.status(404).json({ error: 'no logo' });
    }
    const target = upstream();
    if (target == null) {
      return res.status(404).json({ error: 'no logo' });
    }
    try {
      const response = await fetch(`${target.base}/live/logo/${profile}/${host}`, {
        headers: { ...target.headers, ...identityHeaders(req.user, { aud: 'browser-live' }) },
        signal: AbortSignal.timeout(LOGO_TIMEOUT_MS),
      });
      return await sendLogo(response, res);
    } catch (error) {
      logger.error(`[tenant/browser] a logo could not be fetched: ${error.message}`);
      return res.status(404).json({ error: 'no logo' });
    }
  },
);

/** The tenant's palette (hue by name), for the letter mark of a site that has no logo: the page has no other way to know it. */
router.get('/palette', requireJwtAuth, requireIdentity('browser-live'), async (req, res) => {
  const target = upstream();
  if (target == null) {
    return res.status(502).json({ error: 'the live browser service is not configured' });
  }
  try {
    const response = await fetch(`${target.base}/live/palette`, {
      headers: { ...target.headers, ...identityHeaders(req.user, { aud: 'browser-live' }) },
      signal: AbortSignal.timeout(PICTURE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return res.status(502).json({ error: 'the live browser service did not send its palette' });
    }
    const { palette } = await response.json();
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.json({ palette: palette != null && typeof palette === 'object' ? palette : {} });
  } catch (error) {
    logger.error('[tenant/browser] the palette is unreachable', error);
    return res.status(502).json({ error: 'the live browser service is unreachable' });
  }
});

router.post('/handoff', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { profile, conversationId, page, withTicket } = req.body ?? {};
  const startedAt = Date.now();
  if (typeof profile !== 'string' || !HANDOFF_PROFILE.test(profile)) {
    return res.status(400).json({ granted: false, reason: 'malformed profile' });
  }
  if (
    conversationId !== undefined &&
    (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId))
  ) {
    return res.status(400).json({ granted: false, reason: 'malformed conversation id' });
  }
  if (page !== undefined && (typeof page !== 'string' || !HANDOFF_PAGE.test(page))) {
    return res.status(400).json({ granted: false, reason: 'malformed page' });
  }
  let outcome;
  try {
    outcome = await requestHandoff(req.user, { profile, conversationId, page });
  } catch (error) {
    if (error?.toolError === true) {
      // A refusal in words (an unknown profile, one nobody can be handed): the person's answer, not a fault.
      return res.status(409).json({ granted: false, reason: String(error.message).slice(0, 300) });
    }
    logger.error(`[tenant/browser] handoff for ${profile} failed`, error);
    return res
      .status(502)
      .json({ granted: false, reason: 'the escalation service is unreachable' });
  }
  if (outcome?.granted === true) {
    logger.info(
      `[tenant/browser] handoff of ${profile} granted to user ${req.user?.id} in ${Date.now() - startedAt} ms`,
    );
    // The host decided this handoff is the person's own, and it re-asks that before it serves a screen to the ticket's socket
    // (`screen-route.mjs`): the ticket is only what lets the page open it, as the ticket route's would be.
    const { ticket } = withTicket === true ? tickets.issue(req.user, profile) : {};
    return res.json({
      granted: true,
      deadline: outcome.deadline ?? null,
      ...(ticket != null ? { ticket } : {}),
      ...(outcome.asked ? { asked: outcome.asked } : {}),
    });
  }
  return res.json({
    granted: false,
    reason: typeof outcome?.reason === 'string' ? outcome.reason.slice(0, 300) : 'not granted',
  });
});

module.exports = router;
