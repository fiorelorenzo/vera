/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * Who reaches an agent of a person's own: that person, and nobody else. Two rules hold it.
 *
 * The documents are closed where they are read and written (`ownAgentDoor.ts`, data-schemas): another person's is not there,
 * for any reader, and no route writes one. This file holds what a document does not say:
 *
 *  - which voices a request's person has of their own, read once a request and listed on a copy of the configuration
 *    (`withOwnAgents`): nothing is listed for anybody else, and the cached configuration is never touched; their faces are
 *    added the same way (`withOwnLooks`);
 *  - what a request is told where an id alone is enough to refuse it: a chat on an agent that is gone, a write through a
 *    route of the builder, a grant, a favourite, a project's voice;
 *  - that a program, whoever's key it holds, has none (`closeOwnAgents`);
 *  - that a chat turn on the person's draft is its trial (`ownAgentTrial.js`) and that no other turn writes in a trial's
 *    chat. A draft takes no project and no favourite.
 *
 * With `VERA_OWN_AGENTS` off nobody has a voice of their own.
 */
const { Types } = require('mongoose');
const { personLanguage } = require('@librechat/api');
const {
  logger,
  closeOwnAgents,
  OWN_AGENT_PREFIX,
  ResourceCapabilityMap,
  askingOwner,
  installationWork,
} = require('@librechat/data-schemas');
const { ResourceType, SystemRoles, stripAgentIdSuffix } = require('librechat-data-provider');
const { isOwnVoice, holdOwnVoices, holdsOwnVoice } = require('./tenantAccess');
const { isOwnAgentId, ownVoiceId } = require('./ownAgents');
const { LOOK_VALUES, known } = require('./tenantAgentParts');
const { isGuest } = require('./guestRole');
const { trialTurn } = require('./ownAgentTrial');

const db = () => require('~/models');

/** The request's own records, asked for once. */
const RECORDS = Symbol('ownAgentRecords');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** What a new turn on an agent that is gone, or was never theirs, is refused with. */
const GONE = {
  en: 'This agent is no longer available, so this chat can be read but not continued.',
  it: 'Questo agente non è più disponibile: la chat si può leggere ma non continuare.',
};
const GONE_TYPE = 'own_agent_gone';

/** What a route of the builder answers the person whose agent it is. */
const READ_ONLY = {
  en: 'An agent of your own is edited on its own page, not here.',
  it: 'Un tuo agente si modifica dalla sua pagina, non da qui.',
};

/** The resource types whose resource is an agent's document. */
const AGENT_RESOURCES = [ResourceType.AGENT, ResourceType.REMOTE_AGENT];

const refuseWrite = (req, res) =>
  res
    .status(403)
    .json({ error: 'tenant_own_agent_readonly', message: READ_ONLY[personLanguage(req.headers)] });

/** The voice the agent `agentId` of a person's own is, an added conversation's suffix aside. */
const voiceOfOwnAgent = (agentId) =>
  ownVoiceId(stripAgentIdSuffix(agentId).slice(OWN_AGENT_PREFIX.length));

/** Whether a program is behind the request: a key, or what a key or an outside app started. */
function madeByProgram(req) {
  return req.apiKeyId != null || require('./outside/programKeys').keyOf(req) != null;
}

/**
 * The records of the request's person, the draft included, and their voices held on `req.user`. None for a guest, for a
 * program (to which their documents are closed too) and with the feature off, and then nothing is read. Null when they
 * could not be read: nothing is held, so their own agents are refused, and the rest of the request goes on.
 */
function ownRecords(req) {
  if (process.env.VERA_OWN_AGENTS !== 'true' || !req.user?.id || isGuest(req.user)) {
    return [];
  }
  if (madeByProgram(req)) {
    closeOwnAgents();
    return [];
  }
  req[RECORDS] ??= db()
    .listPersonAgentRecords(req.user.id)
    .then((records) => {
      holdOwnVoices(
        req.user,
        records.map((record) => ownVoiceId(record.id)),
      );
      return records;
    })
    .catch((error) => {
      logger.error(`[own agents] the records could not be read: ${error?.message ?? error}`);
      return null;
    });
  return req[RECORDS];
}

/** An own record as the picker's entries are written. The draft is resolved by name and never offered. */
function specOf(record, maxContextTokens) {
  return {
    name: ownVoiceId(record.id),
    /* A draft on trial may have no name yet; a spec has a label. */
    label: record.name || 'New agent',
    ...(record.state === 'draft' && { showInMenu: false }),
    preset: {
      endpoint: 'agents',
      agent_id: `${OWN_AGENT_PREFIX}${record.id}`,
      ...(maxContextTokens && { maxContextTokens }),
    },
  };
}

/**
 * `config` as the request's person reads it: with their own agents listed after the installation's voices, on a copy, or
 * `config` itself where they have none.
 * @template {{ modelSpecs?: { list?: object[] } } | undefined} C
 * @param {import('express').Request} req
 * @param {C} config
 * @returns {Promise<C>}
 */
async function withOwnAgents(req, config) {
  const records = await ownRecords(req);
  if (!records?.length) {
    return config;
  }
  const list = config?.modelSpecs?.list ?? [];
  const first = list.find((spec) => spec.softDefault === true) ?? list[0];
  const maxContextTokens = first?.preset?.maxContextTokens;
  return {
    ...config,
    modelSpecs: {
      ...config?.modelSpecs,
      list: [...list, ...records.map((record) => specOf(record, maxContextTokens))],
    },
  };
}

/**
 * `face` with the look of each of the person's own agents under its voice id, on a copy. An agent whose record names no
 * character keeps the picture a voice without a face has; with faces off there is nothing to add.
 * @template {{ looks?: Record<string, object> } | undefined} F
 * @param {import('express').Request} req
 * @param {F} face the face cut for this person
 * @returns {Promise<F>}
 */
async function withOwnLooks(req, face) {
  if (!face) {
    return face;
  }
  const looks = ((await ownRecords(req)) ?? [])
    .map((record) => [ownVoiceId(record.id), known(record.look, LOOK_VALUES)])
    .filter(([, look]) => look.character);
  return looks.length ? { ...face, looks: { ...face.looks, ...Object.fromEntries(looks) } } : face;
}

/**
 * The chat chain's gate, before anything looks an agent up: a turn that names an agent or a voice of a person's own that is
 * not the asker's is refused in one sentence, whoever asks, an added conversation's included. The same answer whether the
 * agent was deleted, is somebody else's or never was. A turn on the asker's draft is its trial or is refused
 * (`trialTurn`), and a trial's chat takes no other turn.
 */
async function ownAgentGate(req, res, next) {
  try {
    const body = req.body ?? {};
    const added = body.addedConvo ?? {};
    const voices = [
      ...[body.agent_id, added.agent_id].filter(isOwnAgentId).map(voiceOfOwnAgent),
      ...[body.spec, added.spec].filter(isOwnVoice),
    ];
    const records = await ownRecords(req);
    if (voices.length > 0 && !voices.every((voice) => holdsOwnVoice(req.user, voice))) {
      return res.status(404).json({ type: GONE_TYPE, message: GONE[personLanguage(req.headers)] });
    }
    const draft = records?.find((record) => record.state === 'draft');
    const draftVoice = draft && ownVoiceId(draft.id);
    if (draft && voices.includes(draftVoice)) {
      /* One agent, the draft, and no other beside it. */
      if (voices.some((voice) => voice !== draftVoice)) {
        return res
          .status(404)
          .json({ type: GONE_TYPE, message: GONE[personLanguage(req.headers)] });
      }
      return (await trialTurn(req, res, draft)) ? next() : undefined;
    }
    if (body.conversationId && records?.some((record) => record.trial === body.conversationId)) {
      return res.status(404).json({ type: GONE_TYPE, message: GONE[personLanguage(req.headers)] });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * For a route that changes an agent: refuses the person whose own agent the path names, for `services/tenantOwnAgents.js`
 * alone writes it. Anybody else is passed on and answered as for an id that is not there.
 * @param {string} param the route parameter holding the agent id
 */
function ownAgentReadOnly(param) {
  return async (req, res, next) => {
    try {
      const id = req.params?.[param];
      if (READ_METHODS.has(req.method) || !isOwnAgentId(id)) {
        return next();
      }
      if (!(await db().getAgent({ id, ...askingOwner('author') }, { _id: 1 }))) {
        return next();
      }
      return refuseWrite(req, res);
    } catch (error) {
      return next(error);
    }
  };
}

/**
 * For `/api/permissions/:resourceType/:resourceId`, which names an agent by its document: nobody grants anything on an own
 * agent. Whoever passes these routes without a grant of their own (an administrator of agents) would read and write the
 * grants of a document they cannot see, so for them a document that is not there to the request is not there at all, whether
 * it is another person's or no agent's. Anybody else, the person whose agent it is included, is refused by the head for want
 * of a grant to share, which nothing gives on an own agent.
 */
async function ownAgentPermissions(req, res, next) {
  try {
    const { resourceType, resourceId } = req.params;
    if (!AGENT_RESOURCES.includes(resourceType) || !Types.ObjectId.isValid(resourceId)) {
      return next();
    }
    const { hasCapability } = require('~/server/middleware/roles/capabilities');
    if (
      req.user.role !== SystemRoles.ADMIN &&
      !(await hasCapability(req.user, ResourceCapabilityMap[resourceType]))
    ) {
      return next();
    }
    /* The record is looked up to say whether there is one, after the capability check. */
    const agent = await installationWork('grant-check', () =>
      db().getAgent({ _id: resourceId }, { id: 1 }),
    );
    if (!agent) {
      return res.status(404).json({ message: 'Resource not found' });
    }
    return READ_METHODS.has(req.method) || !isOwnAgentId(agent.id) ? next() : refuseWrite(req, res);
  } catch (error) {
    return next(error);
  }
}

/** The own voices `favorite` names. */
const voicesOfFavorite = ({ agentId, spec }) => [
  ...(isOwnAgentId(agentId) ? [voiceOfOwnAgent(agentId)] : []),
  ...(isOwnVoice(spec) ? [spec] : []),
];

/**
 * `favorites` without those of an agent the person does not have: kept out rather than refused, so that one deleted agent
 * does not block the rest of the list.
 * @param {import('express').Request} req
 * @param {{ agentId?: string, spec?: string }[]} favorites
 */
async function ownFavorites(req, favorites) {
  if (favorites.every((favorite) => voicesOfFavorite(favorite).length === 0)) {
    return favorites;
  }
  /* Unread records are no reason to forget a favourite. */
  const records = await ownRecords(req);
  if (records === null) {
    return favorites;
  }
  /* A draft, on trial or not, is nothing to keep at hand. */
  const drafts = new Set(
    records.filter(({ state }) => state === 'draft').map(({ id }) => ownVoiceId(id)),
  );
  return favorites.filter((favorite) =>
    voicesOfFavorite(favorite).every(
      (voice) => holdsOwnVoice(req.user, voice) && !drafts.has(voice),
    ),
  );
}

/**
 * What a save of `favorites` stores. With `VERA_OWN_AGENTS` off the person is not shown the pins of their own agents, so a
 * save says nothing of them: the stored ones stay, to be there when it is on again.
 * @param {import('express').Request} req
 * @param {{ agentId?: string, spec?: string }[]} favorites
 */
async function favoritesToStore(req, favorites) {
  const shown = await ownFavorites(req, favorites);
  if (process.env.VERA_OWN_AGENTS === 'true') {
    return shown;
  }
  const stored = (await db().getUserById(req.user.id, 'favorites'))?.favorites ?? [];
  const unseen = stored
    .filter((favorite) => voicesOfFavorite(favorite).length > 0)
    .map(({ agentId, spec }) => (agentId ? { agentId } : { spec }));
  return [...shown, ...unseen];
}

/**
 * For a project's routes: a voice of a person's own is a voice id only for a saved agent of the asker's; a draft, which may
 * be thrown away with no trace, takes no project.
 */
async function ownProjectVoice(req, res, next) {
  try {
    const voice = req.body?.voice;
    if (!isOwnVoice(voice)) {
      return next();
    }
    const records = await ownRecords(req);
    if (records?.some((record) => record.state === 'live' && ownVoiceId(record.id) === voice)) {
      return next();
    }
    return res.status(400).json({ error: '`voice` must be an agent id or null' });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  withOwnAgents,
  withOwnLooks,
  ownAgentGate,
  ownAgentReadOnly,
  ownAgentPermissions,
  ownFavorites,
  favoritesToStore,
  ownProjectVoice,
};
