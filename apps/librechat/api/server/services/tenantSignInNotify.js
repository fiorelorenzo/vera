/**
 * TENANT-ONLY. A connected service that refuses because the person's sign-in to it has ended is told to them once (LOR-1862): the head
 * says when one ended and when it works again, and the escalation service words the notification, keeps whether it was told and takes it
 * down (`connection-route.mjs`). Two things say it: the head's own OAuth storage, when a refresh is refused or nothing is left to refresh
 * with (never a server or a network that did not answer), and a Google account's server, whose refusal is a sentence in the tool's answer.
 * Best effort: nothing here holds or fails a call.
 */
const { logger } = require('@librechat/data-schemas');
const { MCPTokenStorage } = require('@librechat/api');
const { reportSignIn } = require('~/server/services/TenantEscalationClient');
const db = require('~/models');

/** How a Google account's server opens an answer that needs the person to sign in (`auth/google_auth.py`, `service_decorator.py`). */
const GOOGLE_REFUSAL =
  /^(?:Error[^\n*]*)?\*\*(?:ACTION REQUIRED: Google (?:sign-in needed|Authentication Needed)|Authentication Required: Token Expired)/;

/** What was last said of each person's server, so that a working one is not reported call after call. A restart says it once more. */
const said = new Map();

/** `user` is the person or their id; `name` is what the person calls the service. */
async function tellSignIn({ user, server, name, ended }) {
  /** A head with no key to the service has none to push through. */
  const id = typeof user === 'string' ? user : user?.id;
  if (!process.env.BROWSER_GATE_KEY || !id || !server) {
    return;
  }
  const key = `${id}|${server}`;
  /* A refusal is always passed on: the service keeps whether it was told, and tries again a push that failed. */
  if (!ended && said.get(key) === false) {
    return;
  }
  said.set(key, ended);
  try {
    const found = typeof user === 'string' ? await db.getUserById(id, '_id email role') : user;
    if (found == null) {
      return;
    }
    await reportSignIn(
      { ...found, id },
      { server, name: name || server, state: ended ? 'ended' : 'restored' },
    );
  } catch (error) {
    /* Said again the next time it is seen. */
    said.delete(key);
    logger.warn(`[tenantSignInNotify] ${server} not reported: ${error.message}`);
  }
}

/** The first text of a tool's answer, however it is wrapped. */
function firstText(answer) {
  if (typeof answer === 'string') {
    return answer;
  }
  if (Array.isArray(answer)) {
    return firstText(answer[0]);
  }
  return typeof answer?.text === 'string' ? answer.text : '';
}

/**
 * Reads what a call of a Google account's tool said of its sign-in: a refusal, or an answer, which says it works. A call that `failed`
 * any other way (a timeout, a stopped turn) says neither.
 */
function noticeGoogleSignIn({ user, server, config, answer, failed = false }) {
  if (!server.startsWith('gws')) {
    return;
  }
  const text = firstText(answer).trimStart();
  const ended = GOOGLE_REFUSAL.test(text);
  if (!ended && (failed || /^Error\b/.test(text))) {
    return;
  }
  void tellSignIn({ user, server, name: config?.title, ended });
}

MCPTokenStorage.onAuthorizationChange = (userId, server, ended) =>
  void tellSignIn({ user: userId, server, ended });

module.exports = { tellSignIn, noticeGoogleSignIn };
