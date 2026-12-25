/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The person's take-over of a Chrome profile's screen, inside the head. The host's escalation service
 * serves the screen as a WebSocket carrying raw RFB, but only to a caller that has its own handoff open on the
 * profile; this proxies it same-origin so the page (a noVNC client) never talks to the host and never holds its key.
 * Everything is 404 unless `TENANT_BROWSER_PANEL=true`, read per request:
 *
 *   POST /api/tenant/screen/:profile/ticket   session auth. Asks the host whether the caller's handoff is open: open ->
 *                                             `{ ticket, wsPath, expiresInMs }`, not open -> 404 `{ code: 'no-handoff' }`.
 *   GET  /api/tenant/screen/:profile/ws       WebSocket (`?ticket=`, subprotocol `binary`), see `attachUpgrade`.
 *   POST /api/tenant/screen/:profile/done     session auth. The person's "I am done": `{ closed, reason? }`.
 *   POST /api/tenant/screen/:profile/timing   session auth and a signable identity, like the others. The page's own account of how long a take-control took, step by step,
 *                                             written to the log as one line (`live in N ms`) and nothing else: it is how the time
 *                                             a person waits for the screen is measured. 204.
 *
 * Auth of the socket is the ticket alone (`tenantScreenTickets.js`: 32 random bytes, 20 s, single use, bound to the
 * user and the profile), plus an Origin that names this very host, since a browser always sends one on a WebSocket
 * and a page of another site must not be able to drive the person's screen with their cookies. No session token is
 * ever in a URL. Every call upstream carries the key and the signed identity of the user the ticket was issued to,
 * so the host decides whose handoff it is, never the head.
 *
 * Close codes the client sees: 4001 `ended` (the host closed the screen: the handoff ended, for any reason),
 * 4002 `refused` (the host would not open it, or could not be reached).
 */
const express = require('express');
const { WebSocketServer } = require('ws');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { watch: watchConnection } = require('~/server/services/liveConnections');
const {
  screenStatus,
  screenDone,
  screenFit,
  screenUnfit,
  openScreenSocket,
} = require('~/server/services/TenantEscalationClient');
const tickets = require('~/server/services/tenantScreenTickets');
const { requireIdentity } = require('~/server/services/tenantIdentityGuard');

const router = express.Router();

/** The host's own profile names. */
const PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const WS_PATH = /^\/api\/tenant\/screen\/([a-z0-9][a-z0-9-]{0,31})\/ws$/;
const SCREEN_PREFIX = '/api/tenant/screen/';

/** Bytes queued toward a slow side before the other is paused, and the level it resumes at. */
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
/** What a client may send before the upstream is open (an RFB greeting is a dozen bytes). */
const MAX_PENDING_BYTES = 64 * 1024;
const MAX_CLIENT_FRAME_BYTES = 4 * 1024 * 1024;

const enabled = () => process.env.TENANT_BROWSER_PANEL === 'true';

const reason = (value, fallback) =>
  typeof value === 'string' && value !== '' ? value.slice(0, 300) : fallback;

router.use((_req, res, next) => {
  if (!enabled()) {
    return res.status(404).json({ error: 'not found' });
  }
  return next();
});

router.param('profile', (_req, res, next, profile) => {
  if (!PROFILE.test(profile)) {
    return res.status(400).json({ code: 'invalid', reason: 'malformed profile' });
  }
  return next();
});

router.post('/:profile/ticket', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { profile } = req.params;
  let outcome;
  try {
    outcome = await screenStatus(req.user, { profile });
  } catch (error) {
    if (error?.unidentified) {
      return res.status(401).json({ error: 'no signed identity for this session' });
    }
    logger.error(`[tenant/screen] status of ${profile} failed`, error);
    return res
      .status(502)
      .json({ code: 'unreachable', reason: 'the screen service is unreachable' });
  }
  const { status, body } = outcome;
  if (status === 200 && body?.ok === true) {
    if (body.open !== true) {
      return res.status(404).json({ code: 'no-handoff' });
    }
    const { ticket, expiresInMs } = tickets.issue(req.user, profile);
    return res.json({
      ticket,
      wsPath: `${SCREEN_PREFIX}${profile}/ws`,
      expiresInMs,
      /* Why somebody asked for this screen, and what to do in it. */
      ...(body.asked ? { asked: body.asked } : {}),
    });
  }
  // The host's 401/403 is about this head's key or identity, not about the person's session: never forward it as such.
  logger.warn(
    `[tenant/screen] host refused the status of ${profile}: ${status} ${body?.code ?? ''}`,
  );
  return res.status(status === 503 ? 503 : 502).json({
    code: typeof body?.code === 'string' ? body.code : 'refused',
    reason: reason(body?.reason, 'the screen service refused'),
  });
});

/** What the page reports, in order: each is the time from the press, so they only grow. */
const TIMING_STEPS = ['grantedMs', 'socketMs', 'connectedMs', 'frameMs'];
/** A take-control that lasted longer than this is not one this reports (the page's own deadlines are far shorter). */
const MAX_TIMING_MS = 10 * 60 * 1000;

router.post('/:profile/timing', requireJwtAuth, requireIdentity('escalation'), (req, res) => {
  const body = req.body ?? {};
  const valid =
    typeof body.started === 'boolean' &&
    TIMING_STEPS.every(
      (step) => Number.isInteger(body[step]) && body[step] >= 0 && body[step] <= MAX_TIMING_MS,
    );
  if (!valid) {
    return res.status(400).json({ code: 'invalid', reason: 'malformed timing' });
  }
  const steps = TIMING_STEPS.map((step) => `${step.slice(0, -2)} ${body[step]}`).join(', ');
  logger.info(
    `[tenant/screen] ${req.params.profile} live in ${body.frameMs} ms (${body.started ? 'handoff started' : 'handoff already open'}; ${steps}) for user ${req.user?.id}`,
  );
  return res.status(204).end();
});

router.post('/:profile/done', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { profile } = req.params;
  let outcome;
  try {
    outcome = await screenDone(req.user, { profile });
  } catch (error) {
    if (error?.unidentified) {
      return res.status(401).json({ error: 'no signed identity for this session' });
    }
    logger.error(`[tenant/screen] done on ${profile} failed`, error);
    return res.status(502).json({ closed: false, reason: 'the screen service is unreachable' });
  }
  if (outcome.status === 200 && outcome.body?.ok === true && outcome.body.closed === true) {
    logger.info(`[tenant/screen] screen of ${profile} released by user ${req.user?.id}`);
    return res.json({ closed: true });
  }
  return res.json({ closed: false, reason: reason(outcome.body?.reason, 'not closed') });
});

/**
 * Full screen on the head: the host sizes the profile's desktop and its Chrome window to the layer, so the remote page is
 * drawn at the viewport's size and not scaled up. The host decides (the caller's own open handoff, a size in range); a host
 * that cannot resize answers `fitted: false` and the screen stays fitted into its box.
 */
router.post('/:profile/fit', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { profile } = req.params;
  const { width, height } = req.body ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    return res.status(400).json({ fitted: false, reason: 'width and height are whole numbers' });
  }
  let outcome;
  try {
    outcome = await screenFit(req.user, { profile, width, height });
  } catch (error) {
    if (error?.unidentified) {
      return res.status(401).json({ error: 'no signed identity for this session' });
    }
    logger.error(`[tenant/screen] fit of ${profile} failed`, error);
    return res.status(502).json({ fitted: false, reason: 'the screen service is unreachable' });
  }
  if (outcome.status === 200 && outcome.body?.ok === true) {
    return res.json({ fitted: true, width: outcome.body.width, height: outcome.body.height });
  }
  return res.json({ fitted: false, reason: reason(outcome.body?.reason, 'not resized') });
});

router.post('/:profile/unfit', requireJwtAuth, requireIdentity('escalation'), async (req, res) => {
  const { profile } = req.params;
  let outcome;
  try {
    outcome = await screenUnfit(req.user, { profile });
  } catch (error) {
    if (error?.unidentified) {
      return res.status(401).json({ error: 'no signed identity for this session' });
    }
    logger.error(`[tenant/screen] unfit of ${profile} failed`, error);
    return res.status(502).json({ restored: false, reason: 'the screen service is unreachable' });
  }
  return res.json({ restored: outcome.status === 200 && outcome.body?.ok === true });
});

/** Answers an upgrade with a plain HTTP refusal and drops the socket. */
function refuse(socket, status, text) {
  if (socket.writable) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  socket.destroy();
}

/** Whether the browser's Origin names the host it asked: a missing, malformed or foreign one is not. */
function sameOrigin(req) {
  const { origin, host } = req.headers;
  if (typeof origin !== 'string' || typeof host !== 'string') {
    return false;
  }
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Forwards `from`'s frames to `to`, pausing `from`'s socket while `to` is backed up. */
function pump(from, to) {
  let paused = false;
  const resume = () => {
    if (paused && to.bufferedAmount < LOW_WATER) {
      paused = false;
      from._socket?.resume();
    }
  };
  from.on('message', (data, isBinary) => {
    if (to.readyState !== to.OPEN) {
      return;
    }
    to.send(data, { binary: isBinary }, resume);
    if (!paused && to.bufferedAmount > HIGH_WATER) {
      paused = true;
      from._socket?.pause();
    }
  });
}

const closeWith = (socket, code, text) => {
  if (socket.readyState === socket.OPEN) {
    socket.close(code, text);
  } else if (socket.readyState === socket.CONNECTING) {
    socket.terminate();
  }
};

/** Bridges an accepted client socket to the host's screen for `user` on `profile`. */
function bridge(client, user, profile) {
  let upstream;
  try {
    upstream = openScreenSocket(user, { profile });
  } catch (error) {
    if (!error?.unidentified) {
      logger.error(`[tenant/screen] cannot open the screen of ${profile}`, error);
    }
    closeWith(client, 4002, 'refused');
    return;
  }

  let opened = false;
  const pending = [];
  let pendingBytes = 0;
  /** Ending the person's access cuts the screen (`services/liveConnections.js`). */
  const unwatch = watchConnection(user?.id, () => {
    closeWith(client, 4003, 'ended');
    upstream.terminate();
  });
  client.on('close', unwatch);

  upstream.on('open', () => {
    opened = true;
    for (const [data, isBinary] of pending) {
      upstream.send(data, { binary: isBinary });
    }
    pending.length = 0;
    pump(upstream, client);
    pump(client, upstream);
    logger.info(`[tenant/screen] screen of ${profile} opened for user ${user?.id}`);
  });
  upstream.on('unexpected-response', (_req, res) => {
    res.resume();
    logger.warn(`[tenant/screen] host refused the screen of ${profile}: ${res.statusCode}`);
    closeWith(client, 4002, 'refused');
    upstream.terminate();
  });
  upstream.on('error', (error) => {
    logger.warn(`[tenant/screen] upstream screen of ${profile}: ${error?.message}`);
    if (!opened) {
      closeWith(client, 4002, 'refused');
    }
  });
  upstream.on('close', () => closeWith(client, opened ? 4001 : 4002, opened ? 'ended' : 'refused'));

  /** Until the upstream is open: hold what the client sends (a few bytes of greeting at most). */
  client.on('message', (data, isBinary) => {
    if (opened) {
      return;
    }
    pendingBytes += data.length;
    if (pendingBytes > MAX_PENDING_BYTES) {
      closeWith(client, 4002, 'refused');
      upstream.terminate();
      return;
    }
    pending.push([data, isBinary]);
  });

  client.on('close', () => {
    if (upstream.readyState === upstream.OPEN) {
      upstream.close(1000);
    } else if (upstream.readyState === upstream.CONNECTING) {
      upstream.terminate();
    }
  });
  client.on('error', (error) => {
    logger.warn(`[tenant/screen] client socket of ${profile}: ${error?.message}`);
    upstream.terminate();
  });
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_CLIENT_FRAME_BYTES,
  perMessageDeflate: false,
  handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
});

/**
 * Serves the screen WebSocket on `server`. It answers only `/api/tenant/screen/:profile/ws` and leaves every other
 * upgrade to whoever else listens (when nobody does, it drops the socket as Node would have). A refusal is a plain
 * HTTP 403 or 404 before the upgrade: the panel off, a foreign or missing Origin, a ticket that is unknown, spent,
 * expired or another profile's.
 * @param {import('node:http').Server} server
 */
function attachUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    const match = WS_PATH.exec(req.url?.split('?')[0] ?? '');
    if (!match) {
      /** The machine relay's browser doors (`machinesRemote.js`) listen on this server too: their upgrades are theirs, and with only the two of them every other one is dropped. */
      const listeners = server.listenerCount('upgrade');
      const machineDoor = (req.url ?? '').startsWith('/api/machines/remote/browser/');
      if (listeners <= 1 || (listeners <= 2 && !machineDoor)) {
        socket.destroy();
      }
      return;
    }
    socket.on('error', () => {});
    if (!enabled()) {
      return refuse(socket, 404, 'Not Found');
    }
    if (!sameOrigin(req)) {
      return refuse(socket, 403, 'Forbidden');
    }
    const [, profile] = match;
    const user = tickets.consume(
      new URL(req.url, 'http://head').searchParams.get('ticket'),
      profile,
    );
    if (!user) {
      return refuse(socket, 403, 'Forbidden');
    }
    return wss.handleUpgrade(req, socket, head, (client) => {
      bridge(client, user, profile);
    });
  });
}

module.exports = router;
module.exports.attachUpgrade = attachUpgrade;
