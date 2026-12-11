/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * A thin MCP client for the dispatch server (`dispatch-mcp/server.mjs`, LOR-168), reused by
 * every tenant route that needs a run's state or output rather than each one repeating the
 * initialize handshake and the session bookkeeping.
 *
 * It speaks to the server's `/head` surface, not to `/mcp` (LOR-598). `/mcp` is the model's: the
 * `dispatch` mount in librechat.yaml names that URL and nothing the model writes can name another.
 * `/head` is the head's own and carries the tools a person's click needs: `head_list_runs`
 * and `head_run_output` (read-only; unlike the model's `list_runs`, listing here does not mark a
 * worker's notes as already repeated to him), `head_answer_run`, his answer to the question
 * a run is blocked on, and (LOR-1050, LOR-1051) `head_stop_run`, `head_message_run`, `head_retry_run` and
 * the read `head_run_changes`: stopping, writing to and giving an agent again are actions on the person's own run,
 * which no tool the model holds can make on his behalf.
 *
 * One more surface, `/handoff/<profile>`, is reached through the same session for a connected machine's coding agent (`machineHandoff`, LOR-946).
 *
 * Reachable because the api container runs with `network_mode: host` (librechat/compose.yml):
 * loopback here is the host's loopback. `DISPATCH_API_KEY` is the same bearer already read from
 * `~/.config/agents-mcp/clients/personal/dispatch.token` for the `dispatch` mount, so this file
 * introduces no new credential: the boundary is the URL, as it is for the memory banks.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');

const BASE_URL = process.env.DISPATCH_HEAD_URL ?? 'http://127.0.0.1:8319/head';
const TOKEN = process.env.DISPATCH_API_KEY ?? '';

/** One session for the whole process, not one per request: the server keeps it in memory
 * (a `Map`, no expiry) until a DELETE it never receives, so nothing is gained by throwing it
 * away between polls. The session is not bound to a person on the server (LOR-637): what makes a
 * call someone's is the `x-assistant-identity` header, signed fresh for EVERY request from the
 * `user` the caller passes, so one session serves every user and no call is ever unidentified. */
let sessionId = null;
let initializing = null;

/** The identity header of `user` for dispatch. An unsignable user (no key, no
 * email, no session) is a refusal here, never a call without identity. */
function identityOf(user) {
  const headers = identityHeaders(user, { aud: 'dispatch' });
  if (Object.keys(headers).length === 0) {
    throw Object.assign(new Error('no signed identity for this user'), { unidentified: true });
  }
  return headers;
}

async function post(headers, body, url = BASE_URL) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify(body),
  });
}

async function ensureSession(user) {
  if (sessionId) {
    return sessionId;
  }
  if (!initializing) {
    initializing = (async () => {
      const response = await post(identityOf(user), {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {},
      });
      if (!response.ok) {
        throw new Error(`dispatch MCP initialize answered ${response.status}`);
      }
      const sid = response.headers.get('mcp-session-id');
      if (!sid) {
        throw new Error('dispatch MCP initialize returned no session id');
      }
      sessionId = sid;
      return sid;
    })().finally(() => {
      initializing = null;
    });
  }
  return initializing;
}

async function rpc(user, method, params, { retry = true, url = BASE_URL, extraHeaders = {} } = {}) {
  if (!TOKEN) {
    throw new Error(
      'DISPATCH_API_KEY is not set; this deployment has no dispatch layer next to it',
    );
  }
  const identity = identityOf(user);
  await ensureSession(user);
  const response = await post(
    { ...identity, ...extraHeaders, 'mcp-session-id': sessionId },
    { jsonrpc: '2.0', id: Date.now(), method, params },
    url,
  );
  if (response.status === 404 && retry) {
    // The server no longer recognises this session (its own restart, ours, or both): get a
    // fresh one and retry exactly once. A loop here would just repeat a failure that a second
    // session cannot fix.
    sessionId = null;
    await ensureSession(user);
    return rpc(user, method, params, { retry: false, url, extraHeaders });
  }
  if (!response.ok) {
    throw new Error(`dispatch MCP server answered ${response.status}`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(payload.error.message || 'dispatch MCP error');
  }
  return payload.result;
}

async function callTool(user, name, args, options) {
  const result = await rpc(user, 'tools/call', { name, arguments: args }, options);
  const text = result?.content?.[0]?.text ?? '';
  if (result?.isError) {
    // The server's own tool errors are plain strings ("no assignment recorded for X"), not JSON. They are
    // marked so a caller can tell a refusal in words from a server that could not be reached.
    throw Object.assign(new Error(text || `${name} failed`), { toolError: true });
  }
  return text ? JSON.parse(text) : null;
}

/** The runs, as the head's panel and tray show them: identifier, state, waitingOn (question,
 * options, kind, the gate), conversationId, and a finished run's report. Read-only, and the only
 * way a route learns whether an identifier is one dispatch actually knows about. With
 * `conversationId` (LOR-711), only the runs asked for in that conversation. */
async function listRuns(user, { conversationId } = {}) {
  try {
    return await callTool(
      user,
      'head_list_runs',
      conversationId === undefined ? {} : { conversationId },
    );
  } catch (error) {
    logger.error('[TenantDispatchClient] head_list_runs failed', error);
    throw error;
  }
}

/** Per conversation of the person, `{ conversationId, live, waiting, unseenEnded }`, most urgent first (a
 * conversation with an agent waiting on the person, then one with agents working, then one with something
 * unseen): what the sidebar shows (LOR-711). A conversation with nothing to show is not listed. */
async function runCounts(user) {
  return callTool(user, 'head_run_counts', {});
}

/** A page of one run's whole typed transcript (LOR-710): the events after `cursor` (the sequence number of the last
 * one the caller has, 0 to start), at most `limit`. Resolves to `{ ok: true, identifier, state, finished, events,
 * nextCursor, more }` or `{ ok: false, code, reason }` (`not-found`: not this person's run, `invalid`); rejects
 * only when dispatch is unreachable. */
async function runEvents(user, identifier, { cursor, limit } = {}) {
  return callTool(user, 'head_run_events', {
    runId: identifier,
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  });
}

/** A run's own output: `{ identifier, state, exitCode, truncated, report, output }`. `tail`
 * defaults to 120 lines server-side; pass a large one to read the run's full scrollback. */
async function runOutput(user, identifier, { tail } = {}) {
  return callTool(user, 'head_run_output', { identifier, tail });
}

/** The signed-in person's answer to the question a run is blocked on (LOR-598): an option by its
 * position, or free text, bound to `questionId` and idempotent by `idempotencyKey`. Resolves to
 * `{ ok: true, ... }` or `{ ok: false, code, reason }`; rejects only when dispatch is unreachable.
 * `by` is not an argument: the dispatch side records the signed identity of `user`. */
async function answerRun(user, identifier, { questionId, optionIndex, answer, idempotencyKey }) {
  return callTool(user, 'head_answer_run', {
    identifier,
    questionId,
    optionIndex,
    answer,
    idempotencyKey,
  });
}

/** The person's "take control" of a Chrome profile (the live browser panel): the same screen handoff the model's
 * `request_handoff` starts, asked through the head's own tool. Resolves to `{ granted: true, deadline }` or
 * `{ granted: false, reason }`. A refusal in words (an unknown profile, none to offer) rejects with an error marked
 * `toolError`; any other rejection is a dispatch that could not be reached. The screen itself is the escalation
 * service's (`TenantEscalationClient`), not dispatch's. */
async function requestHandoff(user, { profile, conversationId, page }) {
  return callTool(user, 'head_request_handoff', {
    profile,
    ...(conversationId ? { conversationId } : {}),
    ...(page ? { page } : {}),
  });
}

/**
 * A connected machine's coding agent asks for a screen handoff (LOR-946), or closes the one its machine opened: the same two tools a
 * client voice's `/handoff/<profile>` surface serves (`request_handoff`, `end_handoff`), called as the machine's person and naming the
 * machine (`x-assistant-machine`, which dispatch takes only on that surface, from this head's bearer). The profile is the URL's.
 * `args` is `{ reason, page?, timeoutMin? }` for a request and `{}` for an end. Resolves to `{ granted, deadline }` or
 * `{ granted: false, reason }` for a request, `{ closed, reason? }` for an end; a refusal in words is an answer. A tool error
 * (a malformed request) rejects with an error marked `toolError`; any other rejection is a dispatch that could not be reached.
 */
async function machineHandoff(user, { profile, machine, name, args }) {
  return callTool(user, name, args, {
    url: new URL(`/handoff/${encodeURIComponent(profile)}`, BASE_URL).href,
    extraHeaders: { 'x-assistant-machine': machine },
  });
}

/** The person has opened a run that ended (`as: 'seen'`) or cleared it (`as: 'dismissed'`) (LOR-675): dispatch
 * keeps the mark on the run's own record, so every device of the person reads the same list. Resolves to
 * `{ ok: true, changed }` or `{ ok: false, code, reason }` (`not-found`: not this person's run, `live`: still
 * going, `invalid`). */
async function clearRun(user, identifier, as) {
  return callTool(user, 'head_clear_run', { identifier, as });
}

/** The person's tap on "Ferma l'incarico" (LOR-1050): the agent's supervisor is told to end its turn. Resolves to `{ ok: true, changed }` or
 * `{ ok: false, code, reason }` (`not-found`: not this person's run, `not-live`, `starting`, `not-running`). */
async function stopRun(user, identifier) {
  return callTool(user, 'head_stop_run', { identifier });
}

/** The person's own note to an agent that is going ("Scrivi all'agente"), idempotent by `idempotencyKey`. It reaches the agent at once (`delivery`: `steer` or
 * `follow_up`) or, when the agent cannot take it, waits with its notes (`delivery: 'queued'`). Resolves to `{ ok: true, id, at, repeated, delivery }`
 * or `{ ok: false, code, reason }` (`not-found`, `not-live`, `invalid`). */
async function messageRun(user, identifier, { text, idempotencyKey }) {
  return callTool(user, 'head_message_run', { identifier, text, idempotencyKey });
}

/** A message of the person to one running sub-agent of their own assignment (LOR-1116). Resolves to `{ ok: true, subagentId }` or `{ ok: false, code, reason }`
 * (`not-found`, `not-live`, `invalid`, `refused`: the sub-agent is not running, in omp's words, `unreachable`: the agent did not answer). */
async function subagentMessage(user, identifier, { subagentId, text }) {
  return callTool(user, 'head_subagent_message', { identifier, subagentId, text });
}

/** Stops one running sub-agent of the person's own assignment; the agent and its other sub-agents go on (LOR-1116). Resolves to `{ ok: true, subagentId,
 * changed }` (`changed` false: it had already ended) or `{ ok: false, code, reason }`. */
async function subagentStop(user, identifier, { subagentId }) {
  return callTool(user, 'head_subagent_stop', { identifier, subagentId });
}

/** "Riprova": an assignment that did not finish, given again as a new one. Resolves to `{ ok: true, identifier, repeated }` or `{ ok: false, code,
 * reason }` (`not-found`, `live`, `not-failed`, `already-retried`, `refused`: the reservation's own words, `invalid`). */
async function retryRun(user, identifier, { idempotencyKey }) {
  return callTool(user, 'head_retry_run', { identifier, idempotencyKey });
}

/** What an assignment changed, whole (LOR-1051): `{ ok: true, branch, base, files, truncated, source, pullRequest }` or `{ ok: false, code, reason,
 * pullRequest? }` (`not-found`, or `gone`, `no-base`, `unreadable` when git cannot say). Read-only. */
async function runChanges(user, identifier) {
  return callTool(user, 'head_run_changes', { identifier });
}

/** "Clear all finished": dismisses every run of the person that ended and was not already opened or dismissed.
 * Resolves to `{ ok: true, cleared: [identifier] }`. */
async function clearFinishedRuns(user) {
  return callTool(user, 'head_clear_finished_runs', {});
}

module.exports = {
  listRuns,
  runOutput,
  answerRun,
  requestHandoff,
  machineHandoff,
  clearRun,
  clearFinishedRuns,
  stopRun,
  messageRun,
  subagentMessage,
  subagentStop,
  retryRun,
  runChanges,
  runCounts,
  runEvents,
};
