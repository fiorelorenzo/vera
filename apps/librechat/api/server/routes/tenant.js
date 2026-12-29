/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * An out-of-band message channel for this deployment. The dispatch layer on the host
 * (the owner's `librechat-say` script, and the `dispatch-mcp` server that headless omp
 * workers talk to) posts a message straight into a conversation as the assistant, and every
 * open tab is told about it over SSE so it renders without a reload.
 *
 * Why this is not `POST /api/agents/v1/events`: that endpoint is the right way to make the
 * agent *do* work asynchronously, and it spends a model call to produce its own words. Here
 * the words already exist. A worker's note has to reach Luca verbatim, at no cost, and with
 * the run's identity on it, so it is a write and a fan-out, not a generation.
 *
 * A post that names no conversation, or one that is gone, is refused: nothing is written into
 * another one, and `librechat-say.mjs` sends the note to the person's devices instead.
 */
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const {
  randomUUID,
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify: verifySignature,
} = require('node:crypto');
const { logger } = require('@librechat/data-schemas');
const {
  GenerationJobManager,
  createAgentTriggerEnvelope,
  getAgentTriggerIdempotencyKey,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { watch: watchConnection } = require('~/server/services/liveConnections');
const { keepSentEndpoints } = require('~/server/services/tenantPushLedger');
const {
  leafOf,
  createInboxOrder,
  TIMING: TURN_TIMING,
} = require('~/server/services/tenantInboxTurn');
const { PLAN_SOURCE, parseTurn, planTurn } = require('~/server/services/tenantPlanTurn');
const db = require('~/models');
const { parseResume, resumeConversation } = require('~/server/services/tenantResume');
const { NOTE_METADATA } = require('~/server/services/tenantNotes');

const router = express.Router();

/** In-process fan-out of the inbox stream. */
const { bus } = require('~/server/services/tenantEvents');
const { trackStream } = require('~/server/services/tenantStreams');

/** Heartbeat below every proxy idle timeout in the path (tailscale serve, then the browser). */
const HEARTBEAT_MS = 20_000;

/** Bounded replay so a tab that reconnects mid-flight does not miss the message that woke it. */
const RECENT_LIMIT = 20;
const recent = [];

function remember(event) {
  recent.push(event);
  if (recent.length > RECENT_LIMIT) {
    recent.shift();
  }
}

/**
 * Push subscriptions live in a file the host also reads, NOT in Mongo, because the sender is
 * the host's dispatch layer and the VAPID private key must stay out of this container: the api
 * process runs third-party MCP servers and a browser. So this endpoint only records what the
 * browser handed it, and `librechat-say.mjs` does the signing and sending outside.
 */
const PUSH_DIR = process.env.TENANT_PUSH_DIR ?? '/app/tenant-push';
const PUSH_FILE = path.join(PUSH_DIR, 'subscriptions.json');

function readSubscriptions() {
  try {
    return JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeSubscriptions(list) {
  fs.mkdirSync(PUSH_DIR, { recursive: true });
  /** Same-directory temp plus rename: the host may read this file at any moment. */
  const tmp = `${PUSH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, PUSH_FILE);
}

/**
 * `tokens -> userId`, from either a mounted JSON file (`TENANT_INBOX_TOKENS_FILE`, rendered by
 * `render-env.mjs` from `tenant.inbox.senders`) or an inline `TENANT_INBOX_TOKENS` JSON env var
 * for a deployment that would rather not mount a file. The file wins when both are set, since
 * a mount is what a multi-sender deployment (Seaview: twenty users, several senders) actually
 * renders; the env var exists for a single-process test or a tenant with one sender and no
 * appetite for a bind mount.
 */
function loadTokenMap() {
  const file = process.env.TENANT_INBOX_TOKENS_FILE;
  if (file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      logger.error(`[tenant/inbox] could not read TENANT_INBOX_TOKENS_FILE at ${file}`, error);
      return null;
    }
  }
  const inline = process.env.TENANT_INBOX_TOKENS;
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch (error) {
      logger.error('[tenant/inbox] TENANT_INBOX_TOKENS is not valid JSON', error);
      return null;
    }
  }
  return null;
}

/** Fixed-size digest so `timingSafeEqual` never throws on a length mismatch (a raw compare of
 * two different-length token strings would either throw or, worse, invite a caller to pad a
 * guess to the right length first). */
function digest(value) {
  return createHash('sha256').update(String(value)).digest();
}

/**
 * Every entry is compared, never short-circuited on the first match: the constant-time
 * property has to hold across the whole map, not just within one comparison, or the total loop
 * time still leaks which entry (if any) an attacker's guess is closest to.
 */
function lookupToken(tokens, presented) {
  const presentedDigest = digest(presented);
  let matched = null;
  for (const [token, userId] of Object.entries(tokens)) {
    if (timingSafeEqual(digest(token), presentedDigest)) {
      matched = userId;
    }
  }
  return matched;
}

/** The services that post notes (`NOTE_SENDERS`, `src/secrets/notice-key.mjs`) and the longest one of their tokens may live. */
const NOTICE_MAX_TTL_SEC = 300;
const NOTICE_SKEW_SEC = 30;
const OBJECT_ID = /^[0-9a-f]{24}$/;

/** `VERA_NOTICE_KEYS` (`<tenant id>,<service>=<base64 public key>,...`, rendered into `secrets.env`): the tenant and each service's key. */
function noticeKeys() {
  const [tenant, ...entries] = (process.env.VERA_NOTICE_KEYS ?? '').split(',');
  const keys = new Map();
  for (const entry of entries) {
    const at = entry.indexOf('=');
    const der = Buffer.from(entry.slice(at + 1), 'base64');
    if (at > 0 && der.length > 0) {
      keys.set(entry.slice(0, at), createPublicKey({ key: der, format: 'der', type: 'spki' }));
    }
  }
  return { tenant, keys };
}

/**
 * The person a notice token speaks to, or null (`v2.<claims>.<Ed25519 signature>`, `src/secrets/notice-key.mjs`): signed by the service it names with that service's
 * own key, for this tenant, and alive. It posts a note into the person's own chat and does nothing else.
 */
function noticeRecipient(presented) {
  const [version, part, signature, ...rest] = presented.split('.');
  if (version !== 'v2' || !signature || rest.length > 0) {
    return null;
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const { tenant, keys } = noticeKeys();
  const key = keys.get(claims?.svc);
  const now = Math.floor(Date.now() / 1000);
  const alive =
    Number.isInteger(claims?.iat) &&
    Number.isInteger(claims.exp) &&
    claims.exp - claims.iat <= NOTICE_MAX_TTL_SEC &&
    claims.iat <= now + NOTICE_SKEW_SEC &&
    now <= claims.exp;
  if (!key || !alive || claims.aud !== 'notice' || claims.tid !== tenant) {
    return null;
  }
  const signed = verifySignature(
    null,
    Buffer.from(`${version}.${part}`),
    key,
    Buffer.from(signature, 'base64url'),
  );
  return signed && OBJECT_ID.test(claims.uid) ? claims.uid : null;
}

/** The person the request's token posts to. `notices` also takes a person's own notice token; without it, a sender's token alone. */
function authorizeSource(req, res, { notices = false } = {}) {
  const presented = req.get('x-tenant-token');
  const person = notices && typeof presented === 'string' ? noticeRecipient(presented) : null;
  if (person) {
    return person;
  }
  const tokens = loadTokenMap();
  if (!tokens || Object.keys(tokens).length === 0) {
    res.status(503).json({ error: 'tenant inbox is not configured' });
    return null;
  }
  if (typeof presented !== 'string' || !presented) {
    logger.warn('[tenant/inbox] rejected a post with a missing token');
    res.status(401).json({ error: 'unauthorized' });
    return null;
  }
  const userId = lookupToken(tokens, presented);
  if (!userId) {
    /** Never log the presented value, nor which of the two failure modes this is: a near-miss
     * token is still a credential, and telling an unrecognized token apart from a malformed
     * one would hand back a hint for free. */
    logger.warn('[tenant/inbox] rejected a post with an unrecognized token');
    res.status(401).json({ error: 'unauthorized' });
    return null;
  }
  return userId;
}

/**
 * Posts and the turn that is answering (`services/tenantInboxTurn.js`): one line per
 * conversation, and a post waits for the answer of the turn that is running before it picks its
 * parent, so it follows that answer and is never its sibling.
 */
const order = createInboxOrder({
  getJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  isSaved: async (conversationId, userId, messageId) =>
    ((await db.getMessages({ conversationId, user: userId, messageId }, 'messageId'))?.length ??
      0) > 0,
  timing: TURN_TIMING,
});

/**
 * Writes one message into a conversation as the assistant, under the thread's leaf at this moment,
 * and tells every open tab. The parent is chosen here, after any wait, never when the post came in.
 * With `once`, a message that is already in the conversation under `messageId` is left as it is: the
 * caller chose the id, and a retry of the same post (the artifacts page's answers) writes nothing twice.
 *
 * @returns {Promise<{ error?: 'gone' | 'unsaved' }>}
 */
async function insertMessage({
  userId,
  conversationId,
  messageId,
  from,
  text,
  preview,
  once = false,
}) {
  const convo = await db.getConvo(userId, conversationId);
  if (!convo) {
    return { error: 'gone' };
  }
  if (
    once &&
    ((await db.getMessages({ conversationId, user: userId, messageId }, 'messageId'))?.length ??
      0) > 0
  ) {
    return {};
  }
  const existing = await db.getMessages(
    { conversationId, user: userId },
    'messageId parentMessageId createdAt',
  );
  const parent = leafOf(existing);

  const saved = await db.saveMessage(
    { userId, isTemporary: convo.isTemporary ?? false, expiredAt: convo.expiredAt ?? null },
    {
      messageId,
      conversationId,
      parentMessageId: parent?.messageId ?? null,
      user: userId,
      isCreatedByUser: false,
      sender: from,
      endpoint: convo.endpoint ?? 'agents',
      model: convo.model ?? null,
      content: [{ type: 'text', text }],
      text: '',
      error: false,
      unfinished: false,
      metadata: NOTE_METADATA,
    },
    { context: 'POST /api/tenant/inbox' },
  );
  if (!saved) {
    return { error: 'unsaved' };
  }

  await db.saveConvo(
    { userId, isTemporary: convo.isTemporary ?? false, expiredAt: convo.expiredAt ?? null },
    { conversationId },
    {
      context: 'POST /api/tenant/inbox',
      ...(saved._id != null ? { appendMessageIds: [saved._id] } : {}),
    },
  );

  const event = {
    id: randomUUID(),
    at: Date.now(),
    userId,
    from,
    conversationId,
    title: convo.title ?? null,
    messageId,
    text,
    preview,
  };
  remember(event);
  bus.emit('message', event);
  logger.info(`[tenant/inbox] ${from} -> ${conversationId} (${text.length} chars)`);
  return {};
}

/**
 * Posts `post` into its conversation now, or, when a turn is answering there (or an earlier post is waiting for it), once that
 * turn's answer is saved: the turn can be blocked on the very call that posted, so the caller is answered at once.
 * Shared by the inbox route and, in process, by the artifacts page (`postNote` on this module's export).
 *
 * @returns {Promise<{ status: 'posted' | 'deferred' | 'gone' | 'unsaved' }>}
 */
async function postNote(post) {
  const { conversationId, userId } = post;
  const deliver = () => order.deliver(conversationId, userId, () => insertMessage(post));
  if (await order.mustWait(conversationId, userId)) {
    void deliver().then(
      ({ error }) => {
        if (error) {
          logger.warn(`[tenant/inbox] a held message for ${conversationId} was dropped: ${error}`);
        }
      },
      (error) => logger.error('[tenant/inbox] failed to post a held message', error),
    );
    return { status: 'deferred' };
  }
  const { error } = await deliver();
  return { status: error ?? 'posted' };
}

router.post('/inbox', express.json({ limit: '256kb' }), async (req, res) => {
  const userId = authorizeSource(req, res, { notices: true });
  if (!userId) {
    return;
  }

  /** A notice writes nothing: the conversation already holds what it is about, and the open pages only toast its preview. */
  const notice = req.body?.notice === true;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!notice && !text) {
    return res.status(400).json({ error: 'text is required' });
  }
  const from =
    typeof req.body?.from === 'string' && req.body.from.trim() ? req.body.from.trim() : 'dispatch';
  /** Plain-text excerpt the sender already reduced from the markdown (`plainPreview` in the
   * assistant repo): the toast uses it, so the client carries no markdown stripper of its own. */
  const preview =
    typeof req.body?.preview === 'string' ? req.body.preview.trim().slice(0, 600) : '';

  try {
    const conversationId =
      typeof req.body?.conversationId === 'string' ? req.body.conversationId : null;
    /** Only the conversation the note names: with none, or one that is gone, nothing is written
     * anywhere else, and the sender notifies the person itself (`librechat-say.mjs`). */
    const convo = conversationId ? await db.getConvo(userId, conversationId) : null;
    if (!convo) {
      return res.status(404).json({ error: 'no conversation to post into' });
    }

    if (notice) {
      bus.emit('notice', {
        at: Date.now(),
        userId,
        from,
        conversationId,
        title: convo.title ?? null,
        preview,
      });
      return res.status(202).json({ conversationId });
    }

    const messageId = randomUUID();
    const { status } = await postNote({ userId, conversationId, messageId, from, text, preview });
    if (status === 'deferred') {
      return res.status(202).json({ messageId, conversationId, deferred: true });
    }
    if (status === 'gone') {
      return res.status(404).json({ error: 'no conversation to post into' });
    }
    if (status === 'unsaved') {
      return res.status(500).json({ error: 'message not saved' });
    }
    res.status(201).json({ messageId, conversationId });
  } catch (error) {
    logger.error('[tenant/inbox] failed to post', error);
    res.status(500).json({ error: 'internal error' });
  }
});

/**
 * The host asks the head to start a conversation's next turn because the person handed a browser back (* `services/tenantResume.js`). Same sender token and loopback reach as the inbox; the conversation must be the token's own
 * person's. Like a note, the resume waits for a turn that is answering there, so its parent is that turn's answer. The open
 * tabs are told (`resume` on the inbox stream) so they start listening for the run the trigger service is about to admit.
 */
router.post('/resume', express.json({ limit: '8kb' }), async (req, res) => {
  const userId = authorizeSource(req, res);
  if (!userId) {
    return;
  }
  const request = parseResume(req.body);
  if (request.error) {
    return res.status(400).json({ resumed: false, reason: request.error });
  }
  const { conversationId } = request;
  const run = async () => {
    /** Required here, not at load: the trigger service builds itself when first required. */
    const { enqueueAgentTrigger } = require('~/server/services/Agents/triggers');
    const outcome = await resumeConversation(userId, request, {
      getConvo: db.getConvo,
      getMessages: db.getMessages,
      leafOf,
      getUser: (id) => db.getUserById(id, 'role tenantId'),
      enqueue: enqueueAgentTrigger,
      createEnvelope: createAgentTriggerEnvelope,
    });
    if (outcome.resumed) {
      bus.emit('resume', { id: randomUUID(), at: Date.now(), userId, conversationId });
      logger.info(`[tenant/resume] ${conversationId} resumed after a browser came back`);
    }
    return outcome;
  };
  /** A held resume answered the host before it ran: when it then does not start, the host's own line (in the tenant's words)
   * is posted here instead, so the person is never left with neither. */
  const fallBack = (why) => {
    logger.warn(`[tenant/resume] a held resume of ${conversationId} did not start: ${why}`);
    if (request.fallback == null) {
      return;
    }
    const text = request.fallback;
    postNote({
      userId,
      conversationId,
      messageId: randomUUID(),
      from: 'handoff',
      text,
      preview: text,
    }).catch((error) => logger.error('[tenant/resume] the fallback line was not posted', error));
  };
  try {
    if (await order.mustWait(conversationId, userId)) {
      void order.deliver(conversationId, userId, run).then(
        (outcome) => {
          if (!outcome.resumed) {
            fallBack(outcome.reason);
          }
        },
        (error) => {
          logger.error('[tenant/resume] a held resume failed', error);
          fallBack('an error');
        },
      );
      return res.status(202).json({ resumed: true, deferred: true });
    }
    const outcome = await order.deliver(conversationId, userId, run);
    if (outcome.resumed) {
      return res.status(202).json({ resumed: true });
    }
    return res.status(outcome.status).json({ resumed: false, reason: outcome.reason });
  } catch (error) {
    logger.error('[tenant/resume] failed to resume', error);
    res.status(500).json({ resumed: false, reason: 'internal error' });
  }
});

/** Whether the request carries the planning service's bearer (`PLANNING_API_KEY`), which only it and the head hold. */
function fromPlanning(req) {
  const key = (process.env.PLANNING_API_KEY ?? '').trim();
  const presented = (req.get('authorization') ?? '').replace(/^Bearer /, '');
  return key !== '' && timingSafeEqual(digest(presented), digest(key));
}

/**
 * The planning service asks for the turn a plan goes on with (`services/tenantPlanTurn.js`): the same call admits it once
 * and says where it stands. The person is the plan's, and the conversation must be theirs.
 */
router.post('/plan-turn', express.json({ limit: '64kb' }), async (req, res) => {
  if (!fromPlanning(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const request = parseTurn(req.body);
  if (request.error) {
    return res.status(400).json({ error: request.error });
  }
  try {
    /** Required here, not at load: the trigger service builds itself when first required. */
    const triggers = require('~/server/services/Agents/triggers');
    const { admitted, ...outcome } = await planTurn(request, {
      getConvo: db.getConvo,
      getMessages: db.getMessages,
      getUser: (id) => db.getUserById(id, 'role tenantId'),
      getJob: (conversationId) => GenerationJobManager.getJob(conversationId),
      createEnvelope: createAgentTriggerEnvelope,
      keyOf: getAgentTriggerIdempotencyKey,
      getDelivery: triggers.getAgentTriggerDelivery,
      enqueue: triggers.enqueueAgentTrigger,
      retire: (key) => triggers.retireAgentTrigger(key, PLAN_SOURCE, 'the plan was dropped'),
    });
    if (admitted) {
      /* The open tabs start listening for the run the trigger service is about to admit. */
      const { userId, conversationId } = request;
      bus.emit('resume', { id: randomUUID(), at: Date.now(), userId, conversationId });
    }
    return res.json(outcome);
  } catch (error) {
    logger.error('[tenant/plan-turn] failed', error);
    return res.status(500).json({ error: 'internal error' });
  }
});

let planTracker;
/** Built on first use: it needs the head's MCP connections, which load after the routes. */
function planTrackerOf() {
  if (planTracker) {
    return planTracker;
  }
  const { createPlanTracker } = require('~/server/services/tenantPlanTracker');
  const { connectionOf, trackerServers } = require('~/server/services/tenantTrackers');
  const { contextOf } = require('~/server/services/machineConnectors');
  const { githubAvailable, githubCall } = require('~/server/services/tenantGithubCalls');
  const { projectsService } = require('~/server/services/projectPages');
  const { identityHeaders } = require('~/server/services/tenantIdentity');
  const { isOutsider } = require('~/server/services/guestRole');
  planTracker = createPlanTracker({
    getUser: (id) => db.getUserById(id, 'email role accessEndedAt personalization.vera'),
    offForVoice: require('~/server/services/tenantVera').offForVoice,
    contextOf,
    getProject: db.getChatProject,
    getLinks: db.getChatProjectTrackerLinks,
    trackerServers,
    connectionOf,
    githubAvailable,
    githubCall,
    projectsService,
    identityHeaders,
    isGuest: isOutsider,
  });
  return planTracker;
}

/**
 * What the planning service reads and writes for a plan as its person: the project's linked trackers and its pages
 * (`services/tenantPlanTracker.js`).
 */
router.post('/plan-tracker', express.json({ limit: '1mb' }), async (req, res) => {
  if (!fromPlanning(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const { parseRequest } = require('~/server/services/tenantPlanTracker');
  const request = parseRequest(req.body);
  if (request.error) {
    return res.status(400).json({ error: request.error });
  }
  try {
    const { status, body } = await planTrackerOf()(request);
    return res.status(status).json(body);
  } catch (error) {
    logger.error(`[tenant/plan-tracker] ${error.message}`);
    return res.status(500).json({ error: 'internal error' });
  }
});

router.get('/inbox/stream', requireJwtAuth, (req, res) => {
  const userId = req.user?.id;

  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const write = (event, name = 'message') => {
    if (res.writableEnded) {
      return;
    }
    res.write(`event: ${name}\nid: ${event.id ?? ''}\ndata: ${JSON.stringify(event)}\n\n`);
    if (typeof res.flush === 'function') {
      res.flush();
    }
  };

  write({ id: 'open', at: Date.now() }, 'open');

  /** A reconnect asks for what it missed by Last-Event-ID, the standard EventSource way. */
  const since = req.get('last-event-id') || req.query?.lastEventId;
  if (since) {
    const idx = recent.findIndex((e) => e.id === since);
    if (idx >= 0) {
      for (const missed of recent.slice(idx + 1)) {
        if (missed.userId === userId) {
          write(missed);
        }
      }
    }
  }

  const onMessage = (event) => {
    if (event.userId === userId) {
      write(event);
    }
  };
  bus.on('message', onMessage);
  /** Ending the person's access closes the stream (`services/liveConnections.js`). */
  const unwatch = watchConnection(userId, () => res.end());

  /** A conversation is about to answer by itself: the tab listens for the run. Not replayed on reconnect. */
  const onResume = (event) => {
    if (event.userId === userId) {
      write({ id: event.id, at: event.at, conversationId: event.conversationId }, 'resume');
    }
  };
  bus.on('resume', onResume);

  /** A reply ended: the tab showing that chat reports it seen (`tenantReplyNotify.js`). Not replayed on reconnect. */
  const onReply = (event) => {
    if (event.userId === userId) {
      write({ id: event.id, at: event.at, conversationId: event.conversationId }, 'reply');
    }
  };
  bus.on('reply', onReply);

  /** Something in a chat is worth a toast, with no message written (a scheduled chat that succeeded). Not replayed on reconnect. */
  const onNotice = ({ userId: theirs, ...notice }) => {
    if (theirs === userId) {
      write(notice, 'notice');
    }
  };
  bus.on('notice', onNotice);

  const beat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
      if (typeof res.flush === 'function') {
        res.flush();
      }
    }
  }, HEARTBEAT_MS);

  /** Both the person leaving and the head ending the stream for an update (`tenantStreams`) end up here. */
  const cleanup = () => {
    unwatch();
    clearInterval(beat);
    bus.off('message', onMessage);
    bus.off('resume', onResume);
    bus.off('reply', onReply);
    bus.off('notice', onNotice);
  };
  trackStream(res, () => {
    cleanup();
    res.end();
  });
  req.on('close', cleanup);
  res.on('close', cleanup);
});

/** The browser needs the VAPID public half at subscribe time. Public by definition. */
router.get('/push/key', requireJwtAuth, (req, res) => {
  const key = process.env.TENANT_PUSH_PUBLIC_KEY;
  if (!key) {
    return res.status(503).json({ error: 'push is not configured' });
  }
  res.json({ publicKey: key });
});

router.post('/push/subscribe', requireJwtAuth, express.json({ limit: '8kb' }), (req, res) => {
  const { endpoint, keys, deviceId, kind } = req.body ?? {};
  if (
    typeof endpoint !== 'string' ||
    !endpoint.startsWith('https://') ||
    !keys?.p256dh ||
    !keys?.auth
  ) {
    return res.status(400).json({ error: 'endpoint and keys.p256dh/keys.auth are required' });
  }
  const device = isDeviceId(deviceId) ? deviceId : null;
  try {
    /** One subscription per device: a browser that rotated its endpoint would otherwise leave
     * the old one behind, and the sender would notify the same phone twice until it 410s. */
    const list = readSubscriptions().filter(
      (s) => s.endpoint !== endpoint && !(device && s.deviceId === device),
    );
    list.push({
      endpoint,
      keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) },
      userId: req.user?.id ?? null,
      /* Who the device is, for the host's services that know a person by their address alone (a browser's owner). */
      email: req.user?.email ?? null,
      deviceId: device,
      kind: kind === 'mobile' || kind === 'desktop' ? kind : undefined,
      userAgent: (req.get('user-agent') ?? '').slice(0, 160),
      subscribedAt: new Date().toISOString(),
    });
    writeSubscriptions(list);
    logger.info(`[tenant/push] subscription recorded (${list.length} total)`);
    res.status(201).json({ subscriptions: list.length });
  } catch (error) {
    logger.error('[tenant/push] could not record the subscription', error);
    res.status(500).json({ error: 'internal error' });
  }
});

const PRESENCE_FILE = path.join(PUSH_DIR, 'presence.json');
const PRESENCE_KEEP_MS = 24 * 60 * 60 * 1000;
/** deviceId -> { kind, active, at, userId }. Written through to `presence.json`, which the host
 * sender reads to decide who is notified (`push-routing.mjs` in the Vera repo). */
const presence = new Map();

function isDeviceId(value) {
  return typeof value === 'string' && /^[\w-]{8,64}$/.test(value);
}

/** A page's heartbeat: `active` is true while the tab is focused and was touched in the last
 * minute, and a page that stops reporting simply ages out on the sender's side. */
router.post('/presence', requireJwtAuth, express.json({ limit: '1kb' }), (req, res) => {
  const { deviceId, kind, active } = req.body ?? {};
  if (!isDeviceId(deviceId) || typeof active !== 'boolean') {
    return res.status(400).json({ error: 'deviceId and active are required' });
  }
  const now = Date.now();
  presence.set(deviceId, {
    kind: kind === 'mobile' ? 'mobile' : 'desktop',
    active,
    at: now,
    userId: req.user?.id ?? null,
  });
  for (const [id, entry] of presence) {
    if (now - entry.at > PRESENCE_KEEP_MS) {
      presence.delete(id);
    }
  }
  try {
    /** A fresh install's mount may not exist yet, as for the subscriptions. */
    fs.mkdirSync(PUSH_DIR, { recursive: true });
    const tmp = `${PRESENCE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(presence))}\n`, { mode: 0o600 });
    fs.renameSync(tmp, PRESENCE_FILE);
  } catch (error) {
    logger.error('[tenant/presence] could not record presence', error);
    return res.status(500).json({ error: 'internal error' });
  }
  res.status(204).end();
});

/**
 * Closing a handled notification on every device.
 *
 * This process cannot send a push (the VAPID key stays on the host, see the subscriptions note
 * above), so reporting "handled" means leaving a request file in `close-requests/` beside the
 * subscriptions. The host's escalation service drains that directory every couple of seconds and
 * sends one close push to every subscribed device (`closeNotifications` in
 * `src/services/notify/librechat-say.mjs` in the Vera repo). The file is the whole protocol:
 * a request is `{ tags?, conversationId?, exceptEndpoint?, userId?, at }`, and the host trusts none of it
 * beyond its shape, because the api process runs third-party MCP servers that can write here too.
 *
 * Two ways in:
 *   POST /notifications/seen     the page: a conversation is open and visible (JWT)
 *   POST /notifications/handled  the service worker: a notification was clicked on this device. A
 *                                worker has no JWT (the access token lives in page memory), so the
 *                                subscription's own endpoint is the credential, checked against the
 *                                stored subscriptions.
 */
const CLOSE_DIR = path.join(PUSH_DIR, 'close-requests');
/** Requests waiting for the host. A host that is down must not let this directory grow without
 * bound; its drain also refuses more than this per pass. */
const CLOSE_QUEUE_MAX = 100;
/** Mirrors `src/shared/push-tags.mjs`: the host rejects anything else anyway. */
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$/;
/** A gate's decision link is only closed by its answer: clicking it elsewhere is not "handled". */
const GATE_TAG_PREFIX = 'gate-';

/** `key -> timestamps`, a sliding window. In memory: one replica, and a restart forgetting it only
 * opens the window early. */
const hits = new Map();
function allow(key, limit, windowMs = 60_000) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
  if (recent.length >= limit) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [k, list] of hits) {
      if (list.every((at) => now - at >= windowMs)) {
        hits.delete(k);
      }
    }
  }
  return true;
}

/** The stored subscription a device subscribed with `endpoint` as, or null. Every stored endpoint
 * is compared, never short-circuited, like the inbox token: the endpoint is the credential of the
 * handled route. */
function knownSubscription(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) {
    return null;
  }
  const presented = digest(endpoint);
  let known = null;
  for (const subscription of readSubscriptions()) {
    if (timingSafeEqual(digest(subscription?.endpoint ?? ''), presented)) {
      known = subscription;
    }
  }
  return known;
}

/** Writes one request for the host: same-directory temp plus rename, so the drain never reads half
 * a file. Only `*.json` counts towards the limit (an orphan `.tmp` from a crash is the host's to
 * clean). Returns false when the queue is full, which the routes answer with 503: the host has
 * stopped draining, and a 204 would say the close was queued. */
function requestClose(request) {
  fs.mkdirSync(CLOSE_DIR, { recursive: true, mode: 0o700 });
  const queued = fs.readdirSync(CLOSE_DIR).filter((n) => n.endsWith('.json')).length;
  if (queued >= CLOSE_QUEUE_MAX) {
    logger.warn(
      `[tenant/notifications] ${queued} close requests are waiting: the host is not draining`,
    );
    return false;
  }
  const name = path.join(CLOSE_DIR, `${Date.now()}-${randomUUID()}`);
  fs.writeFileSync(`${name}.json.tmp`, `${JSON.stringify(request)}\n`, { mode: 0o600 });
  fs.renameSync(`${name}.json.tmp`, `${name}.json`);
  return true;
}

/** The page says the conversation it shows is on screen: whatever was pushed for it is off the
 * devices. TENANT-ONLY: the conversation must be `req.user`'s own (else
 * 404, never "forbidden") and the request names `req.user.id`, so the host closes only that person's
 * devices. */
router.post(
  '/notifications/seen',
  requireJwtAuth,
  express.json({ limit: '1kb' }),
  async (req, res) => {
    const { conversationId } = req.body ?? {};
    if (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) {
      return res.status(400).json({ error: 'conversationId is required' });
    }
    if (!allow(`seen:${req.user?.id ?? 'anonymous'}`, 30)) {
      return res.status(429).json({ error: 'too many reports' });
    }
    try {
      const owned = req.user?.id ? await db.getConvo(req.user.id, conversationId) : null;
      if (!owned) {
        return res.status(404).json({ error: 'no such conversation' });
      }
      const queued = requestClose({
        conversationId,
        userId: String(req.user.id),
        at: Date.now(),
      });
      if (!queued) {
        return res.status(503).json({ error: 'close queue is full' });
      }
      res.status(204).end();
    } catch (error) {
      logger.error('[tenant/notifications] could not record a conversation as seen', error);
      res.status(500).json({ error: 'internal error' });
    }
  },
);

/** The service worker says a notification was clicked on the device that holds `endpoint`. The
 * other devices close it; this one already did. `conversationId`, when the notification carried
 * one, makes the click also count as that conversation being seen (the click opens it). */
router.post('/notifications/handled', express.json({ limit: '1kb' }), (req, res) => {
  const { endpoint, tag, conversationId } = req.body ?? {};
  if (typeof tag !== 'string' || !TAG_PATTERN.test(tag)) {
    return res.status(400).json({ error: 'tag is required' });
  }
  /** The cheapest check first: one bucket for every report, known or not, so a flood costs a
   * counter and not a read of the subscriptions file plus a hash per stored endpoint. Then the
   * guesses get a bucket of their own, so they cannot use up the limit a real device needs. */
  if (!allow('handled:any', 300)) {
    return res.status(429).json({ error: 'too many reports' });
  }
  const subscription = knownSubscription(endpoint);
  if (!subscription) {
    if (!allow('handled:unknown', 30)) {
      return res.status(429).json({ error: 'too many reports' });
    }
    logger.warn('[tenant/notifications] rejected a handled report from an unknown subscription');
    return res.status(403).json({ error: 'unknown subscription' });
  }
  if (!allow(`handled:${digest(endpoint).toString('hex')}`, 20) || !allow('handled:known', 200)) {
    return res.status(429).json({ error: 'too many reports' });
  }
  if (tag.startsWith(GATE_TAG_PREFIX)) {
    return res.status(204).end();
  }
  try {
    const queued = requestClose({
      tags: [tag],
      ...(typeof conversationId === 'string' && CONVERSATION_ID_PATTERN.test(conversationId)
        ? { conversationId }
        : {}),
      exceptEndpoint: endpoint,
      // The close is for the person this device belongs to: the subscription's own
      // `userId` (the endpoint is the credential, the body names no user). An entry with none is the owner's.
      ...(typeof subscription.userId === 'string' && subscription.userId
        ? { userId: subscription.userId }
        : {}),
      at: Date.now(),
    });
    if (!queued) {
      return res.status(503).json({ error: 'close queue is full' });
    }
    res.status(204).end();
  } catch (error) {
    logger.error('[tenant/notifications] could not record a handled notification', error);
    res.status(500).json({ error: 'internal error' });
  }
});

router.delete('/push/subscribe', requireJwtAuth, express.json({ limit: '8kb' }), (req, res) => {
  const { endpoint } = req.body ?? {};
  try {
    const list = readSubscriptions().filter((s) => s.endpoint !== endpoint);
    writeSubscriptions(list);
    res.json({ subscriptions: list.length });
  } catch (error) {
    logger.error('[tenant/push] could not drop the subscription', error);
    res.status(500).json({ error: 'internal error' });
  }
});

/**
 * A person's address changed (`services/tenantChangeAddress.js`): their devices are theirs under the new one, since the host's services find a person's devices by
 * address (a browser's password request), and an address given to somebody else later must not find them.
 */
function renameUserPushState(userId, email) {
  const key = String(userId);
  const all = readSubscriptions();
  const next = all.map((s) => (String(s.userId) === key ? { ...s, email } : s));
  if (next.some((s, i) => s !== all[i] && s.email !== all[i].email)) {
    writeSubscriptions(next);
  }
}

/**
 * Ending a person's access (`services/tenantEndAccess.js`): their push subscriptions and the presence of their devices go, so nothing is pushed to a
 * phone that now belongs to nobody, and their endpoints leave the pushes not yet closed. All are the host sender's input.
 * @returns {number} how many subscriptions were removed
 */
function forgetUserPushState(userId) {
  const key = String(userId);
  const all = readSubscriptions();
  const kept = all.filter((s) => String(s.userId) !== key);
  if (kept.length !== all.length) {
    writeSubscriptions(kept);
  }
  /** Whoever removed the subscriptions, an end of access before this erasure included. */
  keepSentEndpoints(PUSH_DIR, new Set(kept.map((s) => s.endpoint)));
  let touched = false;
  for (const [id, entry] of presence) {
    if (String(entry.userId) === key) {
      presence.delete(id);
      touched = true;
    }
  }
  if (touched) {
    fs.mkdirSync(PUSH_DIR, { recursive: true });
    const tmp = `${PRESENCE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(presence))}\n`, { mode: 0o600 });
    fs.renameSync(tmp, PRESENCE_FILE);
  }
  return all.length - kept.length;
}

module.exports = router;
module.exports.postNote = postNote;
module.exports.forgetUserPushState = forgetUserPushState;
module.exports.renameUserPushState = renameUserPushState;
