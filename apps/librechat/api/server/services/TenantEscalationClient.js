/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The head's calls to the escalation service: the person's open questions, their answers, and the
 * browser handoff. The service decides everything; this file only carries the request with the key the head shares with it and the signed identity of the signed-in
 * person (`user`; an unsignable one fails closed, nothing is sent).
 *
 * The key is `BROWSER_GATE_KEY` (`x-browser-gate-key`), the one the browser card's chat routes
 * already use (`browserGateNotify.js`): the model knows ids but not this. Without it nothing is
 * sent. The service address is the same one `BROWSER_GATE_URL` names (its origin), loopback by
 * default, reachable because the api container runs on the host's network.
 */
const WebSocket = require('ws');
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const DEFAULT_ORIGIN = 'http://127.0.0.1:8321';
const TIMEOUT_MS = 15_000;
/** Opening a handoff starts the profile's browser first, which the escalation service gives 90 s (`handoff-tools.mjs`). */
const HANDOFF_TIMEOUT_MS = 100_000;
/** One RFB message is a rectangle update at most: far under this. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

const origin = () => {
  const configured = process.env.BROWSER_GATE_URL?.trim();
  if (!configured) {
    return DEFAULT_ORIGIN;
  }
  try {
    return new URL(configured).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
};

/** The key and signed identity every call to the service carries. Rejects before anything is sent when this head
 * holds no key, or when this user cannot be signed. */
function authHeaders(user) {
  const key = process.env.BROWSER_GATE_KEY;
  if (!key) {
    throw new Error('BROWSER_GATE_KEY is not set, so the escalation service cannot be asked');
  }
  const identity = identityHeaders(user, { aud: 'escalation' });
  if (Object.keys(identity).length === 0) {
    throw Object.assign(new Error('no signed identity for this user'), { unidentified: true });
  }
  return { 'x-browser-gate-key': key, ...identity };
}

/** One POST to a `/head/...` route. Resolves to `{ status, body }` whatever the service decided
 * (a refusal is an answer), and rejects only when the service cannot be reached at all or this
 * head holds no key. */
async function post(user, path, payload, timeoutMs = TIMEOUT_MS) {
  const response = await fetch(`${origin()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(user) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

/**
 * The head's question cards. Each call is the signed-in person's own tap: the escalation
 * service checks the key, the signed identity and that the question is theirs. The value of a password rides in
 * the body of `submitSecret` and nowhere else: this file never logs a body, and a failure is reported by its
 * error alone.
 */
async function askCall(user, path, payload, label) {
  try {
    return await post(user, path, payload);
  } catch (error) {
    logger.error(`[TenantEscalationClient] ${label} failed`, error);
    throw error;
  }
}

/** The signed-in person's open questions (and ones closed in the last minute). */
const listAsks = (user) => askCall(user, '/head/asks', {}, '/head/asks');

/**
 * The escalation service's stream of "your open questions changed": an event with no body each time a question is
 * created or closed, so the head's card refetches its list at once instead of at its next poll. The key and the signed
 * identity ride on the request; the service tells each person's stream apart from another's by the identity. Resolves to the
 * response, still open; throws, with nothing sent, when there is no key or no signable identity.
 */
function openAsksStream(user, signal) {
  return fetch(`${origin()}/head/asks/stream`, {
    headers: { ...authHeaders(user), accept: 'text/event-stream' },
    signal,
  });
}

/** A password typed in a request's card. */
const submitSecret = (user, { gateId, value }) =>
  askCall(user, '/head/ask/secret', { gateId, value }, '/head/ask/secret');

/** The person declines a password request. */
const cancelSecret = (user, { gateId }) =>
  askCall(user, '/head/ask/secret/cancel', { gateId }, '/head/ask/secret/cancel');

/** A gate no run's panel answers, answered with an option by position or a line of text. */
const answerAsk = (user, { gateId, optionIndex, text, action, content, idempotencyKey }) =>
  askCall(
    user,
    '/head/ask/gate',
    { gateId, optionIndex, text, action, content, idempotencyKey },
    '/head/ask/gate',
  );

/**
 * What a handoff route answered, as the callers of the old dispatch client read it: the answer itself (`{ granted, deadline }`,
 * `{ granted: false, reason }`, `{ closed, reason? }`), or a rejection. A refusal in words (a request the service will not take, an account
 * that may not) rejects with an error marked `toolError`; any other rejection is a service that could not be reached.
 */
function handoffAnswer(status, body, what) {
  if (status === 200 && body?.ok === true) {
    const { ok: _ok, ...answer } = body;
    return answer;
  }
  if ([400, 401, 403, 409].includes(status) && typeof body?.reason === 'string') {
    throw Object.assign(new Error(body.reason), { toolError: true });
  }
  throw new Error(`escalation service answered ${status} to ${what}`);
}

/** The person's "take control" of a Chrome profile (the live browser panel): the same screen handoff the model's
 * `request_handoff` starts, asked of the escalation service on the person's own tap. Resolves to `{ granted: true, deadline }` or
 * `{ granted: false, reason }`. */
async function requestHandoff(user, { profile, conversationId, page }) {
  try {
    const { status, body } = await post(user, '/head/handoff/request', {
      profile,
      ...(conversationId ? { conversationId } : {}),
      ...(page ? { page } : {}),
    });
    return handoffAnswer(status, body, '/head/handoff/request');
  } catch (error) {
    if (!error.toolError) {
      logger.error('[TenantEscalationClient] /head/handoff/request failed', error);
    }
    throw error;
  }
}

/**
 * A connected machine's coding agent asks for a screen handoff, or closes the one its machine opened: the same two tools a
 * client voice's `/handoff/<profile>` surface serves (`request_handoff`, `end_handoff`), called as the machine's person and naming the
 * machine. The profile is the request's. `args` is `{ reason, page?, timeoutMin? }` for a request and `{}` for an end. Resolves to
 * `{ granted, deadline }` or `{ granted: false, reason }` for a request, `{ closed, reason? }` for an end.
 */
async function machineHandoff(user, { profile, machine, name, args }) {
  try {
    const { status, body } = await post(
      user,
      '/head/handoff/machine',
      { profile, machine, name, args },
      HANDOFF_TIMEOUT_MS,
    );
    return handoffAnswer(status, body, '/head/handoff/machine');
  } catch (error) {
    if (!error.toolError) {
      logger.error('[TenantEscalationClient] /head/handoff/machine failed', error);
    }
    throw error;
  }
}

/** A connected machine's question to its person: `{ status, body: { ok, id, deadline } }`. */
async function machineAsk(user, question) {
  try {
    return await post(user, '/head/ask/machine', question);
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/ask/machine failed', error);
    throw error;
  }
}

/** Where a machine's question stands: `{ status, body: { ok, status, answer, deadline, now } }`. */
async function machineAskStatus(user, { machine, id }) {
  try {
    return await post(user, '/head/ask/machine/status', { machine, id });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/ask/machine/status failed', error);
    throw error;
  }
}

/** A connected machine's notification to its person: `{ status, body: { ok, sent } }`. */
async function machineNotify(user, notification) {
  try {
    return await post(user, '/head/notify/machine', notification);
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/notify/machine failed', error);
    throw error;
  }
}

/** A person was added by name to a project or a chat: told as that person, `{ by, name, path }`. */
async function shareNotify(user, notification) {
  try {
    return await post(user, '/head/notify/share', notification);
  } catch (error) {
    logger.warn(`[TenantEscalationClient] /head/notify/share failed: ${error.message}`);
    return null;
  }
}

/** Where the person's yes to a machine's use of a key that asks first stands: `{ status, body: { ok, status, id } }`. */
async function machineLease(user, request) {
  try {
    return await post(user, '/head/lease/machine', request);
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/lease/machine failed', error);
    throw error;
  }
}

/** Closes the waiting questions of a machine that may no longer ask. */
async function machineAskClose(user, machine) {
  try {
    return await post(user, '/head/ask/machine/close', { machine });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/ask/machine/close failed', error);
    throw error;
  }
}

/** Whether the caller's own handoff is open on `profile`: `{ status, body: { ok, open, heldBy, deadline } }`. */
async function screenStatus(user, { profile }) {
  try {
    return await post(user, '/head/screen/status', { profile });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/screen/status failed', error);
    throw error;
  }
}

/** The caller's "I am done" on `profile`: `{ status, body: { ok, closed } }`. */
async function screenDone(user, { profile }) {
  try {
    return await post(user, '/head/screen/done', { profile });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/screen/done failed', error);
    throw error;
  }
}

/** Full screen: the host sizes the profile's desktop and its Chrome window to `{ width, height }`. */
async function screenFit(user, { profile, width, height }) {
  try {
    return await post(user, '/head/screen/fit', { profile, width, height });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/screen/fit failed', error);
    throw error;
  }
}

/** Leaving full screen: the host puts the desktop and the window back. */
async function screenUnfit(user, { profile }) {
  try {
    return await post(user, '/head/screen/unfit', { profile });
  } catch (error) {
    logger.error('[TenantEscalationClient] /head/screen/unfit failed', error);
    throw error;
  }
}

/** The upstream WebSocket to the host's screen of `profile` (raw RFB, subprotocol `binary`), still connecting. It
 * carries the key and the signed identity and no Origin. Throws, with nothing sent, when there is no key or
 * no signable identity. The caller owns every event, including a refusal (`unexpected-response`). */
function openScreenSocket(user, { profile }) {
  const headers = authHeaders(user);
  const url = `${origin().replace(/^http/, 'ws')}/head/screen/${encodeURIComponent(profile)}`;
  return new WebSocket(url, ['binary'], {
    headers,
    handshakeTimeout: TIMEOUT_MS,
    maxPayload: MAX_FRAME_BYTES,
  });
}

/** A chat paused on a question, or had it answered: the service pushes the person, and takes the push down. */
const announcePause = (user, pause) =>
  askCall(user, '/chat-pause/asked', pause, '/chat-pause/asked');
const closePausePush = (user, pause) =>
  askCall(user, '/chat-pause/answered', pause, '/chat-pause/answered');

/** A chat's reply ended: the service pushes it to the person when they are not looking. */
const reportReplyEnded = (user, reply) =>
  askCall(user, '/chat-reply/ended', reply, '/chat-reply/ended');

/** A matter of the person's rounds that cannot wait: the service words it and pushes it. */
const reportUrgent = (user, matter) =>
  askCall(user, '/initiative/urgent', matter, '/initiative/urgent');

/** A connected service's sign-in ended, or works again: the service tells the person once. */
const reportSignIn = (user, report) =>
  askCall(user, '/connection/sign-in', report, '/connection/sign-in');

/** An app of theirs got in, still tries after it was closed, or calls far more than it does: the service tells the person. */
const reportOutside = (user, report) =>
  askCall(user, '/connection/outside', report, '/connection/outside');

module.exports = {
  reportOutside,
  reportSignIn,
  reportUrgent,
  announcePause,
  closePausePush,
  reportReplyEnded,
  listAsks,
  openAsksStream,
  submitSecret,
  cancelSecret,
  answerAsk,
  requestHandoff,
  machineHandoff,
  machineAsk,
  machineAskStatus,
  machineAskClose,
  machineLease,
  machineNotify,
  shareNotify,
  screenStatus,
  screenDone,
  screenFit,
  screenUnfit,
  openScreenSocket,
};
