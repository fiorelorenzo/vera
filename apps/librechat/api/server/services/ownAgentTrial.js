/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md, "Trying an agent".
 *
 * The trial of an agent being made: a normal turn on the person's draft (`agent_own_<draftId>`), run from its page before
 * it is saved. That a turn is a trial is decided here, from the record (`trialTurn`), never from what the browser says, and
 * is kept on the request (`req.ownTrial`) for the whole turn, so that a save while it runs gives it nothing more.
 *
 * A trial writes nothing:
 *  - every connector is held to reading, whatever its level on the sheet (`ownAgentLevels.js`);
 *  - of everything else only what `trialAllows` names is in the model's tools and runs when called; a tool nobody listed
 *    there is refused. What a call would ask for is refused, never asked;
 *  - the chat is temporary, so no memory, skill, learner or title is made of it, and the services are told so.
 *
 * It leaves no trace in the chats: one conversation a person, named by the draft (`record.trial`), in no list, shared,
 * copied or exported by nobody, and deleted when the draft is saved, thrown away, replaced or started again, else by the
 * expiry every temporary chat has. Its cost is the person's, booked as a trial (`TRIAL_USAGE_CONTEXT`).
 */
const { Constants, normalizeServerName } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');
const { Constants: AgentConstants } = require('@librechat/agents');
const { personLanguage, GenerationJobManager, isScheduleFireRequest } = require('@librechat/api');
const { tenantAccess } = require('./tenantAccess');

const db = () => require('~/models');

/** What of each of the installation's services only reads, by the names the service lists. */
const SERVICE_READS = Object.freeze({
  workspace: [
    'workspace_list',
    'workspace_read',
    'workspace_view_image',
    'workspace_search',
    'workspace_stat',
  ],
  skills: ['list_skills', 'skill_usage', 'get_skill', 'skill_history'],
  artifacts: ['list_artifacts', 'get_artifact'],
  pages: ['page_read', 'page_list', 'page_history'],
  projects: [
    'list_projects',
    'project_repositories',
    'list_project_pages',
    'read_project_page',
    'search_project_pages',
  ],
  planning: ['plan_status', 'plan_board'],
  watch: ['watch_list'],
  escalation: ['list_browser_profiles'],
  dispatch: [],
  code: ['code_status', 'code_run', 'code_ticket'],
  'code-reader': ['repo_search', 'repo_read', 'repo_history'],
});
/** Any other service of the installation is a memory mount, whatever its name: recall alone. */
const MEMORY_READS = ['recall'];

/** The service of the installation the tool `name` is of, and the tool's name on it; undefined for a connector's. */
function serviceOf(name) {
  let found;
  for (const server of Object.keys(tenantAccess()?.serviceServers ?? {})) {
    const suffix = `${Constants.mcp_delimiter}${normalizeServerName(server)}`;
    if (name.endsWith(suffix) && suffix.length > (found?.suffix.length ?? 0)) {
      found = { server, suffix };
    }
  }
  return found && { server: found.server, tool: name.slice(0, -found.suffix.length) };
}

/**
 * Whether a trial may hold and run the tool `name`. A connector's tool passes here and is held to reading by its level,
 * which refuses what nobody knows to only read.
 * @param {string} name as the model calls it
 */
function trialAllows(name) {
  if (!name.includes(Constants.mcp_delimiter)) {
    /* The head's own tools that only read: finding a tool, a file and a skill. */
    const { TOOL_SEARCH, READ_FILE, SKILL_TOOL } = AgentConstants;
    return [TOOL_SEARCH, READ_FILE, SKILL_TOOL].includes(name);
  }
  const service = serviceOf(name);
  if (!service) {
    return true;
  }
  const reads = Object.hasOwn(SERVICE_READS, service.server)
    ? SERVICE_READS[service.server]
    : MEMORY_READS;
  /* The head drops a server's own name in front of a tool's: both forms are one tool. */
  return reads.includes(service.tool) || reads.includes(`${service.server}_${service.tool}`);
}

/** What the model of a trial is told besides what every turn of the agent is. */
const TRIAL_NOTE =
  'This is a trial of this agent: the person is trying it from its page before saving it. A trial writes nothing. You can only read: the tools that would send, save, change, delete, schedule, publish, share, remember or ask are not there. Where your work would send, file, save or change something, write it out here in the chat instead and say in words what you would have done. Never say that something was sent, saved or changed.';

const BUSY = {
  en: 'The trial is still answering. Wait for it, or stop it.',
  it: 'La prova sta ancora rispondendo. Aspetta che finisca, oppure fermala.',
};
const OVER = {
  en: 'This trial is closed. Send your message again to start a new one.',
  it: 'Questa prova è chiusa. Invia di nuovo il messaggio per iniziarne un’altra.',
};
const BUSY_TYPE = 'own_agent_trial_busy';
const OVER_TYPE = 'own_agent_trial_over';

/** People whose trial turn is between the gate and its run. */
const starting = new Set();

const refuse = (req, res, status, type, words) => {
  res.status(status).json({ type, message: words[personLanguage(req.headers)] });
};
const over = (req, res) => refuse(req, res, 409, OVER_TYPE, OVER);
const busy = (req, res) => refuse(req, res, 409, BUSY_TYPE, BUSY);

/** Whether a turn on `conversationId` is running, a retry of the same submission aside. */
async function running(conversationId, clientRequestId) {
  if (!conversationId) {
    return false;
  }
  const job = await GenerationJobManager.getJob(conversationId);
  return (
    job?.status === 'running' &&
    !(clientRequestId && job.metadata?.idempotencyClientRequestId === clientRequestId)
  );
}

/**
 * The chat chain's half for a turn that reaches the person's draft: refused where it is no chat turn of theirs from the
 * page or the chat, or another is running; else marked as a trial, temporary, and stripped of what a browser could add.
 * @param {{ id: string, trial?: string }} draft the person's draft, read for this request
 * @returns {Promise<boolean>} whether the turn goes on
 */
async function trialTurn(req, res, draft) {
  const body = req.body;
  const conversationId = body.conversationId;
  if (
    req.path === '/resume' ||
    req._isAgentTrigger === true ||
    isScheduleFireRequest(req) ||
    body.addedConvo
  ) {
    over(req, res);
    return false;
  }
  if (conversationId && conversationId !== Constants.NEW_CONVO && conversationId !== draft.trial) {
    over(req, res);
    return false;
  }
  const userId = req.user.id;
  if (starting.has(userId)) {
    busy(req, res);
    return false;
  }
  /* Gone while the draft was read: `close` has passed, and the lock would be held until a restart. */
  if (res.closed || res.destroyed) {
    return false;
  }
  starting.add(userId);
  res.once('close', () => starting.delete(userId));
  if (await running(draft.trial, body.clientRequestId)) {
    busy(req, res);
    return false;
  }
  req.ownTrial = { id: draft.id, conversation: draft.trial, allows: trialAllows };
  body.isTemporary = true;
  delete body.ephemeralAgent;
  delete body.files;
  delete body.manualSkills;
  delete body.chatProjectId;
  return true;
}

/** Deletes a trial's conversation and messages, stopping the turn that runs on it. */
async function removeConversation(userId, conversationId) {
  const job = await GenerationJobManager.getJob(conversationId);
  if (job?.status === 'running' || job?.status === 'requires_action') {
    await GenerationJobManager.abortJob(conversationId, { expectedCreatedAt: job.createdAt });
  }
  await db().deleteConvos(userId, { conversationId }, { allowEmpty: true });
}

/**
 * Makes `conversationId`, the one this turn writes, the trial's; the one before it is deleted. False where the draft is
 * gone or another turn started meanwhile.
 */
async function bindTrial(req, conversationId) {
  const { ownTrial } = req;
  if (!ownTrial || ownTrial.conversation === conversationId) {
    return true;
  }
  /* Deleted first: a delete that fails must leave the old chat named by the draft. Whoever else binds meanwhile replaces it too. */
  if (ownTrial.conversation) {
    await removeConversation(req.user.id, ownTrial.conversation);
  }
  return db().bindPersonAgentTrial(req.user.id, ownTrial.id, ownTrial.conversation, conversationId);
}

/** After a trial's turn: what it wrote after its draft was saved, thrown away or started again is deleted too. */
async function sweepTrial(req, conversationId) {
  if (!req.ownTrial) {
    return;
  }
  try {
    const draft = await db().getPersonAgentDraft(req.user.id);
    if (draft?.id !== req.ownTrial.id || draft.trial !== conversationId) {
      await removeConversation(req.user.id, conversationId);
    }
  } catch (error) {
    /* It stays temporary, and expires. */
    logger.warn(`[own agents] a closed trial could not be removed: ${error?.message ?? error}`);
  }
}

/**
 * Ends the trial of `draft`, if it has one: its turn stops, its chat is deleted, and the draft names none.
 * @param {{ id: string }} user
 * @param {{ id: string, trial?: string } | null | undefined} draft
 */
async function closeTrial(user, draft) {
  if (!draft?.trial) {
    return;
  }
  /* Deleted first: a chat the draft no longer names is one any agent may take up, share or export. */
  await removeConversation(user.id, draft.trial);
  await db().bindPersonAgentTrial(user.id, draft.id, draft.trial, undefined);
  /* Again: the turn just stopped may have kept its partial answer while the draft still named the chat (`sweepTrial`). */
  await removeConversation(user.id, draft.trial);
}

/** Ends the trial of the draft, and takes away the document the trial was run on. */
async function dropDraft(user, draft) {
  if (!draft) {
    return;
  }
  await closeTrial(user, draft);
  /* Read here: the chat routes load this module, and need nothing of the compile. */
  await require('./ownAgents').removeDocument(user, draft.id);
}

/**
 * For a route that shares or copies a chat: a trial's is neither.
 * @param {(req: import('express').Request) => unknown} conversationOf
 */
function noTrialChat(conversationOf) {
  return async (req, res, next) => {
    const conversationId = process.env.VERA_OWN_AGENTS === 'true' && conversationOf(req);
    if (!conversationId) {
      return next();
    }
    try {
      const draft = await db().getPersonAgentDraft(req.user.id);
      if (draft?.trial === conversationId) {
        return res.status(404).json({ message: 'Conversation not found' });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = {
  TRIAL_NOTE,
  noTrialChat,
  trialAllows,
  trialTurn,
  busy,
  bindTrial,
  sweepTrial,
  closeTrial,
  dropDraft,
  removeConversation,
};
