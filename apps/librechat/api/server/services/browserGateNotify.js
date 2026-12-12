const { logger } = require('@librechat/data-schemas');
const { Constants } = require('librechat-data-provider');
const { identityHeaders } = require('~/server/services/tenantIdentity');

/**
 * Product patch: tells the browser guard what the person answered in a browser card
 * (docs/head/browser.md, "The browser card").
 *
 * A browser confirmation is answered in the chat through the head's own tool approval. The guard
 * (the escalation service) lets the held call through exactly once only if it hears the answer, bound
 * to that one call, so the resume route reports it here BEFORE the run resumes and the shim's
 * retry of the call is already allowed or refused. The report is best effort and bounded: the
 * person's decision takes effect whether or not the guard answered, and a guard that did not hear
 * an approval refuses the call (it fails closed), so a lost report costs a retry, never a wrong yes.
 * The guard requires a shared key (`BROWSER_GATE_KEY`, header `x-browser-gate-key`); without it nothing is sent
 * and an error is logged, which has the same result as a lost report.
 *
 * TENANT-ONLY (LOR-637): the report also carries the answering person's signed identity (`x-vera-identity`,
 * aud `escalation`), taken from the session (`req.user`) and never from the body; the guard
 * accepts a decision only from the user it asked. An unsignable session sends none and the guard refuses.
 * The `userId` body field stays.
 */

const DEFAULT_GATE_URL = 'http://127.0.0.1:8321/browser-gate';
/** The resume is held for at most this long while the guard is told. */
const NOTIFY_TIMEOUT_MS = 2000;

/** The guard's own `<tool>_mcp_<server>` rule: a browser mount is `browser` or `browser-<name>`. */
const isBrowserTool = (name) => {
  if (typeof name !== 'string') {
    return false;
  }
  const at = name.lastIndexOf(Constants.mcp_delimiter);
  if (at <= 0) {
    return false;
  }
  const server = name.slice(at + Constants.mcp_delimiter.length);
  return server === 'browser' || server.startsWith('browser-');
};

const chatDecisionUrl = () => {
  const base = process.env.BROWSER_GATE_URL?.trim() || DEFAULT_GATE_URL;
  return `${base.replace(/\/+$/, '')}/chat-decision`;
};

/** A yes is `approve`; reject, edit, respond and anything unrecognized are a no, like the resume route's own mapping. */
const guardDecision = (decision) => (decision === 'approve' ? 'approve' : 'reject');

/**
 * One report, bounded. Resolves to whether the guard acknowledged it, and never rejects.
 *
 * @param {object} params
 * @param {string} params.toolUseId
 * @param {'approve' | 'reject'} params.decision
 * @param {string} params.conversationId
 * @param {string} params.userId
 * @param {object} [params.user] The signed-in session, for the signed identity
 * @param {string} params.key The shared key the guard requires (`BROWSER_GATE_KEY`)
 */
async function reportDecision({ toolUseId, decision, conversationId, userId, user, key }) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${NOTIFY_TIMEOUT_MS}ms`));
    }, NOTIFY_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([
      (async () => {
        const response = await fetch(chatDecisionUrl(), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-browser-gate-key': key,
            ...identityHeaders(user, { aud: 'escalation' }),
          },
          body: JSON.stringify({ toolUseId, decision, conversationId, userId }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return response.json();
      })(),
      deadline,
    ]);
    if (answer?.ok !== true) {
      throw new Error(
        `refused: ${typeof answer?.reason === 'string' ? answer.reason : 'no reason'}`,
      );
    }
    return true;
  } catch (error) {
    logger.warn(
      `[BrowserGate] Could not tell the guard the ${decision} for call ${toolUseId} of ${conversationId}; ` +
        `the guard refuses the call without it: ${error?.message ?? error}`,
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tells the guard what the person decided for every browser call of a tool approval. Calls of any other
 * server are not reported. Never throws.
 *
 * @param {object} params
 * @param {string} params.userId The person who decided
 * @param {object} [params.user] The signed-in session (`req.user`) of the person who decided
 * @param {string} params.conversationId
 * @param {object} params.pendingAction The action the decisions answer
 * @param {Array<{ tool_call_id: string, decision: string }>} params.decisions
 * @returns {Promise<number>} How many reports the guard acknowledged
 */
async function notifyBrowserDecisions({ userId, user, conversationId, pendingAction, decisions }) {
  try {
    const payload = pendingAction?.payload;
    if (
      payload?.type !== 'tool_approval' ||
      !Array.isArray(payload.action_requests) ||
      !Array.isArray(decisions) ||
      typeof userId !== 'string' ||
      typeof conversationId !== 'string'
    ) {
      return 0;
    }
    const byCall = new Map(decisions.map((decision) => [decision?.tool_call_id, decision]));
    const browserCalls = payload.action_requests.flatMap((request) => {
      const resolution = byCall.get(request?.tool_call_id);
      return resolution == null || !isBrowserTool(request.name)
        ? []
        : [{ toolUseId: request.tool_call_id, decision: guardDecision(resolution.decision) }];
    });
    if (browserCalls.length === 0) {
      return 0;
    }
    const key = process.env.BROWSER_GATE_KEY?.trim();
    if (!key) {
      logger.error(
        `[BrowserGate] BROWSER_GATE_KEY is not set: ${browserCalls.length} browser decision(s) of ` +
          `${conversationId} were not reported, so the guard refuses those calls`,
      );
      return 0;
    }
    const results = await Promise.all(
      browserCalls.map((call) => reportDecision({ ...call, conversationId, userId, user, key })),
    );
    return results.filter(Boolean).length;
  } catch (error) {
    logger.warn('[BrowserGate] Could not report the browser decisions', error);
    return 0;
  }
}

module.exports = { notifyBrowserDecisions, isBrowserTool, NOTIFY_TIMEOUT_MS };
