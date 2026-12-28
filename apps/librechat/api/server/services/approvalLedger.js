const { logger, installationWork } = require('@librechat/data-schemas');
const { Constants, APPROVED_IN_CHAT_MARK } = require('librechat-data-provider');
const { agentLabel, storedAgentId } = require('./ownVoiceIds');
const db = require('~/models');

/**
 * Product patch: the ledger of chat approval decisions (docs/develop/head/approval-ledger.md, "The approval ledger").
 *
 * Two writers, one row per decision on one paused tool call:
 *  - `recordApprovalDecisions`, at the resume route once the person's decision has been claimed:
 *    who, what (a code), which conversation and tool, when. Reject, respond, approve and edit all
 *    land here, and the arguments never do; a short summary of the facts (recipient count and
 *    domains, an amount, a page host, a file name and size) does (`buildApprovalSummary`).
 *  - `recordApprovalOutcome`, when an approved call ends, with the same `done` / `failed` /
 *    `unknown` words the receipts use. The receipts call it for a call `toolApproval.ask` gates;
 *    for every other MCP call the person approved in a card (a browser mount's, asked by a hook)
 *    `_call` calls it through `takeApprovedCall`.
 *
 * A ledger that cannot be written never blocks the approval or the call: the failure is logged
 * at error level and the person's decision still takes effect.
 */

const MAX_REASON_CHARS = 500;
/**
 * Bound on the write, so a store that never answers cannot hold up the resume. It is the bound
 * the route already puts on the steering setup beside it (`STEER_RESUME_SETUP_TIMEOUT_MS`): past
 * this point the approval is spent and a late acknowledgement is answered with a 409.
 */
const WRITE_TIMEOUT_MS = 1000;
const CODES = new Set(['approve', 'reject', 'edit', 'respond']);

/**
 * The MCP calls approved in a card that have not run yet, in this process: the resume route that
 * records the decision starts the run that makes the call, so the two share a process. `_call`
 * asks `takeApprovedCall` for each call it makes and tells the ledger how an approved one ended.
 * An entry that is never taken (the person stopped the run after approving) goes after an hour,
 * and the map is bounded. After an api restart between the decision and the call the entry is
 * gone and the row keeps no outcome; the page then shows it as unknown once it is a day old.
 */
const APPROVED_CALL_TTL_MS = 60 * 60 * 1000;
const MAX_APPROVED_CALLS = 500;
/** @type {Map<string, number>} call key -> when the entry expires */
const approvedCalls = new Map();
/**
 * The same for a tool that is not an MCP call (`create_file`, a code run): the run reports its end when its batch finishes
 * (`recordNativeCallOutcome`), where an MCP call tells the ledger itself as it runs. Kept apart so that `takeApprovedCall` stays
 * the MCP calls' and a native call's entry is spent only by its own outcome.
 * @type {Map<string, number>}
 */
const approvedNativeCalls = new Map();

const approvedCallKey = (userId, conversationId, toolCallId) =>
  JSON.stringify([String(userId), String(conversationId), String(toolCallId)]);

function rememberApprovedCall({ userId, conversationId, toolCallId }, calls = approvedCalls) {
  const now = Date.now();
  for (const [key, expires] of calls) {
    if (expires <= now || calls.size >= MAX_APPROVED_CALLS) {
      calls.delete(key);
    }
  }
  calls.set(approvedCallKey(userId, conversationId, toolCallId), now + APPROVED_CALL_TTL_MS);
}

/**
 * The files a card named for a call (name, size, digest), kept with the approval for the one process that runs the call: the head puts the bytes in
 * only if the file still has the digest the person was shown (`mcpWorkspaceFiles.js`). Same life as `approvedCalls`.
 * @type {Map<string, { expires: number, files: Array<{ argument: string, path: string, sha256: string }> }>}
 */
const approvedFiles = new Map();

function rememberApprovedFiles({ userId, conversationId, toolCallId, files }) {
  const kept = (Array.isArray(files) ? files : [])
    .filter((file) => typeof file?.sha256 === 'string' && file.sha256 !== '')
    .map(({ argument, path, sha256 }) => ({ argument, path, sha256 }));
  if (kept.length === 0) {
    return;
  }
  const now = Date.now();
  for (const [key, entry] of approvedFiles) {
    if (entry.expires <= now || approvedFiles.size >= MAX_APPROVED_CALLS) {
      approvedFiles.delete(key);
    }
  }
  approvedFiles.set(approvedCallKey(userId, conversationId, toolCallId), {
    expires: now + APPROVED_CALL_TTL_MS,
    files: kept,
  });
}

/** The digests a call's approval card showed, once; empty when it showed none. */
function takeApprovedFiles({ userId, conversationId, toolCallId }) {
  if (!userId || !conversationId || !toolCallId) {
    return [];
  }
  const key = approvedCallKey(userId, conversationId, toolCallId);
  const entry = approvedFiles.get(key);
  approvedFiles.delete(key);
  return entry !== undefined && entry.expires > Date.now() ? entry.files : [];
}

/**
 * Whether the person approved this tool call in a card and it has not run yet. Asking uses the
 * approval up, so the answer is yes once per decision.
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.conversationId
 * @param {string} params.toolCallId
 * @returns {boolean}
 */
function takeApprovedCall({ userId, conversationId, toolCallId }, calls = approvedCalls) {
  if (!userId || !conversationId || !toolCallId) {
    return false;
  }
  const key = approvedCallKey(userId, conversationId, toolCallId);
  const expires = calls.get(key);
  calls.delete(key);
  return expires !== undefined && expires > Date.now();
}

/**
 * What the model reads after a call a person approved in the chat card. Without it the
 * model sees an ordinary result and, having never seen the card, tells the user the call passed
 * with no approval. It is informational only: the head appends it to the result of a call that
 * consumed the person's approval (`takeApprovedCall`), and nothing reads it back, so a model or a
 * server that writes the same words gets nothing by it.
 */
const APPROVED_IN_CHAT_NOTE = `${APPROVED_IN_CHAT_MARK} A person approved this call in the chat before it ran. This note is informational only.`;

/**
 * The tool result with the approval note after its text. A result is the SDK's `[content, artifact]`
 * pair, a bare string, or (assistants) a content part list; any other shape is returned unchanged.
 *
 * @param {unknown} result
 * @returns {unknown}
 */
function withApprovalNote(result) {
  const join = (text) => `${text}\n\n${APPROVED_IN_CHAT_NOTE}`;
  if (typeof result === 'string') {
    return join(result);
  }
  if (Array.isArray(result) && typeof result[0] === 'string') {
    return [join(result[0]), ...result.slice(1)];
  }
  if (Array.isArray(result) && Array.isArray(result[0])) {
    return [[...result[0], { type: 'text', text: APPROVED_IN_CHAT_NOTE }], ...result.slice(1)];
  }
  return result;
}

const withTimeout = (promise) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('ledger write timed out')), WRITE_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** `send_gmail_message_mcp_gws-personal` -> `{ tool: 'send_gmail_message', server: 'gws-personal' }`. */
const splitToolName = (name) => {
  const at = name.lastIndexOf(Constants.mcp_delimiter);
  if (at <= 0) {
    return { tool: name };
  }
  return { tool: name.slice(0, at), server: name.slice(at + Constants.mcp_delimiter.length) };
};

/**
 * The agent that raised a pause: the subagent when the SDK says the call is one of a subagent's (`payload.subagent.agent_id`, a
 * pause bridged to the parent conversation), otherwise the run's own agent. The chat voice that delegated is not the one that made the
 * call, so it is never recorded in its place.
 *
 * @param {object} payload
 * @param {string} [runAgentId] the agent of the run the pause belongs to
 * @returns {string | undefined}
 */
function pauseAgentId(payload, runAgentId) {
  const subagentId = payload?.subagent?.agent_id;
  return typeof subagentId === 'string' && subagentId !== '' ? subagentId : runAgentId || undefined;
}

/**
 * TENANT-ONLY: the messages the person said to send again knowing they may arrive twice, for the receipts that would refuse the
 * same call once more (`mcpWriteReceipts.js`). Same life as `approvedCalls`.
 * @type {Map<string, number>}
 */
const resentCalls = new Map();

/** Whether this call was approved as a second try of one that may have left; yes once per decision. */
const takeResentCall = (call) => takeApprovedCall(call, resentCalls);

/**
 * @param {object} params
 * @param {string} params.userId The person who decided
 * @param {string} params.conversationId
 * @param {object} params.pendingAction The action the card belonged to
 * @param {Array<{ tool_call_id: string, decision: string, reason?: string }>} params.decisions
 * @param {string} [params.agentId] The agent of the run; a pause a subagent raised is recorded under that subagent
 */
async function recordApprovalDecisions({
  userId,
  conversationId,
  pendingAction,
  decisions,
  agentId,
}) {
  const payload = pendingAction?.payload;
  if (payload?.type !== 'tool_approval' || !Array.isArray(payload.action_requests)) {
    return 0;
  }
  const byCall = new Map(
    (Array.isArray(decisions) ? decisions : []).map((d) => [d?.tool_call_id, d]),
  );
  const decidedAt = new Date();
  const ownerId = pauseAgentId(payload, agentId);
  const rows = [];
  for (const request of payload.action_requests) {
    const resolution = byCall.get(request.tool_call_id);
    if (resolution == null || typeof request.name !== 'string') {
      continue;
    }
    /** What the resume route does with an unrecognized decision: it rejects (`toSdkDecision`). */
    const decision = CODES.has(resolution.decision) ? resolution.decision : 'reject';
    const named = splitToolName(request.name);
    if (decision === 'approve' || decision === 'edit') {
      /**
       * The call is about to run: whoever runs it tells the ledger how it ended. An MCP call does as it runs (`takeApprovedCall`),
       * any other tool when its batch ends (`recordNativeCallOutcome`).
       */
      if (named.server == null) {
        rememberApprovedCall(
          { userId, conversationId, toolCallId: request.tool_call_id },
          approvedNativeCalls,
        );
      } else {
        rememberApprovedCall({ userId, conversationId, toolCallId: request.tool_call_id });
        if (resolution.twice === true) {
          rememberApprovedCall(
            { userId, conversationId, toolCallId: request.tool_call_id },
            resentCalls,
          );
        }
        rememberApprovedFiles({
          userId,
          conversationId,
          toolCallId: request.tool_call_id,
          files: request.files,
        });
      }
    }
    /** Required here, like `GenerationJobManager` below: the write path loads with every MCP call. */
    const { buildApprovalSummary, messagesSaid } = require('@librechat/api');
    const message = messagesSaid([request]);
    const summary = buildApprovalSummary(request);
    const question = pendingAction.questions?.[request.tool_call_id];
    rows.push({
      user: userId,
      conversationId,
      actionId: pendingAction.actionId,
      toolCallId: request.tool_call_id,
      name: request.name,
      ...named,
      ...(ownerId && { agentId: ownerId }),
      ...(pendingAction.responseMessageId && { messageId: pendingAction.responseMessageId }),
      decision,
      ...(summary && { summary }),
      ...(message && { message }),
      ...(question && { asked: { ask: question.ask, done: question.done } }),
      ...(decision === 'reject' &&
        typeof resolution.reason === 'string' &&
        resolution.reason.length > 0 && { reason: resolution.reason.slice(0, MAX_REASON_CHARS) }),
      decidedAt,
    });
  }
  if (rows.length === 0) {
    return 0;
  }
  try {
    return await withTimeout(db.recordApprovalDecisions(rows));
  } catch (error) {
    logger.error(
      `[ApprovalLedger] Could not record ${rows.length} decision(s) of ${conversationId}; the decision still applies`,
      error,
    );
    return 0;
  }
}

/**
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.conversationId
 * @param {string} params.toolCallId
 * @param {'done' | 'failed' | 'unknown'} [params.outcome] What the server answered
 * @param {'replay' | 'refused'} [params.withheld] The receipts did not run the call
 */
async function recordApprovalOutcome({ userId, conversationId, toolCallId, outcome, withheld }) {
  if (!userId || !conversationId || !toolCallId) {
    return false;
  }
  try {
    const matched = await withTimeout(
      db.settleApprovalOutcome({ user: userId, conversationId, toolCallId, outcome, withheld }),
    );
    if (!matched) {
      logger.warn(
        `[ApprovalLedger] No decision recorded for call ${toolCallId} of ${conversationId}; its outcome has no row`,
      );
    }
    return matched;
  } catch (error) {
    logger.error(
      `[ApprovalLedger] Could not record the outcome of call ${toolCallId} of ${conversationId}`,
      error,
    );
    return false;
  }
}

/**
 * How a tool that is not an MCP call ended, once the person approved it in a card: an MCP call tells the ledger itself, as it runs
 * (`_call` and the write receipts), but a native tool (`create_file`, a code run) has no such hook, so the run reports each call of a
 * finished batch here. A call nobody approved in a card is not in the ledger and is left alone.
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.conversationId
 * @param {string} params.toolCallId
 * @param {string} params.toolName
 * @param {boolean} params.failed the tool answered with an error
 * @returns {Promise<boolean>} whether an outcome was recorded
 */
async function recordNativeCallOutcome({ userId, conversationId, toolCallId, toolName, failed }) {
  if (typeof toolName !== 'string' || splitToolName(toolName).server != null) {
    return false;
  }
  if (!takeApprovedCall({ userId, conversationId, toolCallId }, approvedNativeCalls)) {
    return false;
  }
  return recordApprovalOutcome({
    userId,
    conversationId,
    toolCallId,
    outcome: failed ? 'failed' : 'done',
  });
}

/** What the list says of a pause's messages; nothing where it holds none. */
const said = (requests = []) => {
  const { messagesSaid } = require('@librechat/api');
  const message = messagesSaid(requests);
  return message ? { message } : {};
};

/** The two pauses that wait for a person: a tool approval, and a question the voice asked. */
const WAITING_PAUSES = new Set(['tool_approval', 'ask_user_question']);

/**
 * The chats of the viewer whose run is paused right now and waits for them, the one that has waited longest first: read from the job
 * store, the one place that holds a pause until it is answered. A run a person stopped, an answered pause and one past its expiry are
 * not listed by the store as active, so nothing here can go stale. A subagent's pause waits on its parent's job, so it is here like
 * any other. `tools` are the names of the calls a tool approval holds, and is empty for a question. Nothing reads the arguments.
 *
 * @param {object} params
 * @param {string} params.viewerId
 * @param {string} [params.tenantId]
 * @returns {Promise<Array<{ conversationId: string, title: string | null, tools: string[], since: string, app?: string }>>}
 *   `app` is the outside app whose question a chat is.
 */
async function listWaitingChats({ viewerId, tenantId }) {
  /** Required here for the same reason as the models below: the write paths load with every MCP call. */
  const { GenerationJobManager } = require('@librechat/api');
  const streamIds = await GenerationJobManager.getActiveJobIdsForUser(viewerId, tenantId);
  const jobs = await Promise.all(
    streamIds.map((streamId) => GenerationJobManager.getJob(streamId)),
  );
  const waiting = [];
  for (const [index, job] of jobs.entries()) {
    const pendingAction = job?.metadata?.pendingAction;
    if (
      job?.status !== 'requires_action' ||
      job.metadata?.userId !== viewerId ||
      !WAITING_PAUSES.has(pendingAction?.payload?.type)
    ) {
      continue;
    }
    waiting.push({
      conversationId: pendingAction.conversationId ?? streamIds[index],
      tools: (pendingAction.payload.action_requests ?? []).map(
        (request) => splitToolName(request.name).tool,
      ),
      ...said(pendingAction.payload.action_requests),
      asks: Object.values(pendingAction.questions ?? {}).map((question) => question.ask),
      since: new Date(pendingAction.createdAt).toISOString(),
    });
  }
  if (waiting.length === 0) {
    return [];
  }
  const { Conversation } = require('~/db/models');
  const { appsOfChats } = require('~/server/services/outside/askedChats');
  const ids = waiting.map((chat) => chat.conversationId);
  const [conversations, apps] = await Promise.all([
    Conversation.find({ user: viewerId, conversationId: { $in: ids } })
      .select('conversationId title')
      .lean(),
    appsOfChats(viewerId, ids),
  ]);
  const titles = new Map(conversations.map((each) => [each.conversationId, each.title || null]));
  return waiting
    .sort((a, b) => a.since.localeCompare(b.since))
    .map((chat) => ({
      ...chat,
      title: titles.get(chat.conversationId) ?? null,
      ...(apps.has(chat.conversationId) && { app: apps.get(chat.conversationId) }),
    }));
}

/** The name a question of Vera Code has in the ledger's tool column and search. */
const QUESTION_TOOL = 'vera_code';

/**
 * A question of Vera Code the person answered in the app, as a row of the ledger: who and when, what was asked and which of its
 * answers was chosen. It belongs to no conversation, so the gate's id stands in for the conversation, the action and the call, which
 * also makes a second write of the same answer a no-op. Words the person typed are never kept.
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.gateId
 * @param {{ title: string, card?: string, answer?: string }} params.asked what the escalation service says was answered
 */
async function recordAnsweredQuestion({ userId, gateId, asked }) {
  try {
    return await withTimeout(
      db.recordApprovalDecisions([
        {
          user: userId,
          conversationId: gateId,
          actionId: gateId,
          toolCallId: gateId,
          name: QUESTION_TOOL,
          tool: QUESTION_TOOL,
          decision: 'respond',
          question: {
            title: asked.title.slice(0, 500),
            ...(asked.card && { card: asked.card.slice(0, 200) }),
            ...(asked.answer && { answer: asked.answer.slice(0, 200) }),
          },
        },
      ]),
    );
  } catch (error) {
    logger.error(`[ApprovalLedger] Could not record the answer to ${gateId}`, error);
    return 0;
  }
}

/**
 * One page of the ledger for the approval ledger page (docs/develop/head/approval-ledger.md, "The approval ledger page").
 *
 * A person sees their own decisions; `canReadAll` (the audit log capability, checked by the
 * route) widens that to every decision the tenant context lets through, never to another
 * tenant's. Nothing here reads the arguments: the row is what the ledger holds, a name for the
 * decider and for the voice, and whether the conversation can be opened.
 *
 * A conversation is offered only on the viewer's own rows and only while it still exists: a
 * manager reading someone else's decision cannot open that person's chat, so no link and no title
 * is sent for it.
 *
 * The ledger holds what was decided. What still waits is listed apart, by `listWaitingChats`.
 *
 * @param {object} params
 * @param {string} params.viewerId
 * @param {boolean} params.canReadAll
 * @param {string} [params.state]
 * @param {string} [params.q]
 * @param {string} [params.cursor]
 * @param {number} [params.limit]
 * @param {object} [params.servers] the installation's MCP servers, which say which tools are messages
 */
async function listApprovalLedger({
  viewerId,
  canReadAll,
  state,
  q,
  cursor,
  limit,
  servers,
  language = 'en',
}) {
  /** Required here, not at the top: the write paths above load with every MCP call, and a suite
   * that mocks `@librechat/data-schemas` must not have to build the models to import them. */
  const { User, Agent, Conversation } = require('~/db/models');
  const list = () =>
    db.listApprovalLedger({
      ...(canReadAll ? {} : { user: viewerId }),
      state,
      q,
      cursor,
      limit,
    });
  /* TENANT-ONLY: everybody's rows are an administrator's to read, after the capability check (`canReadAll`). */
  const page = await (canReadAll ? installationWork('administration', list) : list());

  const viewer = String(viewerId);
  const userIds = [...new Set(page.rows.map((row) => String(row.user)))];
  /* An agent of a person's own is named only to its person: to anyone else its rows say "A personal agent". */
  const agentIds = [...new Set(page.rows.map((row) => row.agentId).filter(Boolean))].map(
    storedAgentId,
  );
  const ownConversationIds = [
    ...new Set(
      page.rows
        .filter((row) => String(row.user) === viewer && row.question == null)
        .map((row) => row.conversationId),
    ),
  ];
  const [users, agents, conversations] = await Promise.all([
    userIds.length > 0
      ? installationWork('directory', () =>
          User.find({ _id: { $in: userIds } })
            .select('name username email')
            .lean(),
        )
      : [],
    agentIds.length > 0
      ? installationWork('directory', () =>
          Agent.find({ id: { $in: agentIds } })
            .select('id name')
            .lean(),
        )
      : [],
    ownConversationIds.length > 0
      ? Conversation.find({ user: viewer, conversationId: { $in: ownConversationIds } })
          .select('conversationId')
          .lean()
      : [],
  ]);
  const userName = new Map(
    users.map((user) => [String(user._id), user.name || user.username || user.email || null]),
  );
  const voiceName = new Map(agents.map((agent) => [agent.id, agent.name || null]));
  const openable = new Set(conversations.map((conversation) => conversation.conversationId));

  /** A row written before messages were kept says at least its channel, when its tool is still described as one. */
  const { createMessageDescriber } = require('@librechat/api');
  const describe = createMessageDescriber(servers);
  const messageOfRow = (row) => {
    if (row.message) {
      return row.message;
    }
    const found = row.name ? describe(row.name) : undefined;
    return found && { channel: found.label, count: 1 };
  };

  const rows = page.rows.map((row) => {
    const own = String(row.user) === viewer;
    return {
      id: String(row._id),
      decidedAt: row.decidedAt.toISOString(),
      tool: row.tool,
      server: row.server ?? null,
      decision: row.decision,
      state: row.state,
      outcome: row.outcome ?? null,
      withheld: row.withheld ?? null,
      reason: row.reason ?? null,
      ...(row.summary && { summary: row.summary }),
      ...(row.asked && { asked: row.asked }),
      ...(messageOfRow(row) && { message: messageOfRow(row) }),
      ...(row.question && { question: row.question }),
      who: { name: userName.get(String(row.user)) ?? null, own },
      voice: (row.agentId && agentLabel(voiceName, row.agentId, language)) || null,
      conversation:
        own && row.question == null
          ? { id: row.conversationId, exists: openable.has(row.conversationId) }
          : null,
    };
  });

  return {
    scope: canReadAll ? 'all' : 'own',
    rows,
    counts: page.counts,
    nextCursor: page.nextCursor,
    startedAt: page.startedAt ? page.startedAt.toISOString() : null,
  };
}

module.exports = {
  recordApprovalDecisions,
  recordApprovalOutcome,
  recordNativeCallOutcome,
  listApprovalLedger,
  listWaitingChats,
  recordAnsweredQuestion,
  takeApprovedCall,
  takeResentCall,
  takeApprovedFiles,
  rememberApprovedFiles,
  withApprovalNote,
  APPROVED_IN_CHAT_NOTE,
  splitToolName,
};
