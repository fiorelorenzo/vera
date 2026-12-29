/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * The chat of somebody who is only in a team (`PERSON`). Their request is not judged, it is rebuilt: of the body a turn keeps the
 * words, the place in their conversation, their own files and the model they ask for, and the agent is theirs (`ownAgents.js`,
 * `outsiderAgent`). An agent, endpoint, tool, spec, prompt, added conversation or parameter the body names is not there for the
 * rest of the request.
 */
const { isPerson } = require('~/server/services/guestRole');

/*
 * The routers that hold these guards load in specs with the libraries stood in for, so what a turn needs is required when one runs.
 */

/** `EModelEndpoint.agents`, spelled here for the same reason. */
const AGENTS_ENDPOINT = 'agents';
/** What a turn of theirs keeps of the body; the second line is what an answer to a paused turn says. */
const TURN_FIELDS = [
  'text',
  'sender',
  'isCreatedByUser',
  'clientTimestamp',
  'messageId',
  'parentMessageId',
  'conversationId',
  'overrideParentMessageId',
  'responseMessageId',
  'isRegenerate',
  'isContinued',
  'editedContent',
  'isTemporary',
  'quotes',
  'files',
  'model',
  'timezone',
  'clientRequestId',
  'actionId',
  'generationCreatedAt',
  'decisions',
  'partial',
  'typed',
  'answer',
  'answers',
];
const FILE_FIELDS = ['file_id', 'filename', 'filepath', 'type', 'width', 'height', 'bytes'];
/** How much their attachments may hold together: a stranger to the installation, on its disk. */
const OUTSIDE_ATTACHMENT_BYTES = 1024 ** 3;
/** What an upload or a removal of theirs keeps: never an agent, an assistant or a tool resource to put the file in. */
const UPLOAD_FIELDS = ['file_id', 'temp_file_id', 'width', 'height', 'files'];

const pick = (source, fields) =>
  Object.fromEntries(
    fields.filter((field) => source?.[field] !== undefined).map((field) => [field, source[field]]),
  );

/** The files `named` by id, as the database holds them, or null where one is not `userId`'s. */
async function ownFiles(named, userId) {
  if (!Array.isArray(named) || !named.every((file) => typeof file?.file_id === 'string')) {
    return null;
  }
  const ids = [...new Set(named.map((file) => file.file_id))];
  const found = (await require('~/models').getFiles({ file_id: { $in: ids }, user: userId })) ?? [];
  return found.length === ids.length ? found.map((file) => pick(file, FILE_FIELDS)) : null;
}

/** Rebuilds the body of a chat request of somebody only in a team; anybody else's passes untouched. */
async function outsiderTurn(req, res, next) {
  if (!isPerson(req.user)) {
    return next();
  }
  try {
    const body = pick(req.body, TURN_FIELDS);
    if (body.files !== undefined) {
      body.files = await ownFiles(body.files, req.user.id);
      if (body.files === null) {
        return res.status(404).json({ error: 'File not found' });
      }
    }
    const { OUTSIDER_AGENT_ID } = require('~/server/services/ownAgents');
    req.body = { ...body, endpoint: AGENTS_ENDPOINT, agent_id: OUTSIDER_AGENT_ID };
    return next();
  } catch (error) {
    return next(error);
  }
}

/** Rebuilds the body of their upload or removal of a file: an attachment of a message, and nothing else. */
async function outsiderFiles(req, res, next) {
  if (!isPerson(req.user)) {
    return next();
  }
  const body = pick(req.body, UPLOAD_FIELDS);
  if (req.method !== 'POST') {
    req.body = body;
    return next();
  }
  try {
    /* What is already held, not this file: one upload, as large as any upload may be, can pass the line. */
    const held =
      (await require('~/models').getFiles({ user: req.user.id }, null, { bytes: 1 })) ?? [];
    if (held.reduce((sum, file) => sum + (file.bytes ?? 0), 0) >= OUTSIDE_ATTACHMENT_BYTES) {
      return res
        .status(413)
        .json({ message: 'Your attached files fill your space. Delete a chat’s files first.' });
    }
    req.body = { ...body, endpoint: AGENTS_ENDPOINT, message_file: 'true' };
    return next();
  } catch (error) {
    return next(error);
  }
}

/** Their removal of a conversation names one of theirs and nothing else: no endpoint, and no thread of the installation's assistants. */
function outsiderDelete(req, res, next) {
  if (!isPerson(req.user)) {
    return next();
  }
  const conversationId = req.body?.arg?.conversationId;
  if (typeof conversationId !== 'string' || conversationId === '') {
    return res.status(400).json({ error: 'Invalid conversationId' });
  }
  req.body = { arg: { conversationId } };
  return next();
}

/**
 * Which of the product's vendors answers, and with which model: `asked` where it is a model of a vendor they hold a key of, else the
 * middle model of the first such vendor. With no key, the refusal a person account is told (`ownKeyNeededError`).
 */
async function chooseModel(user, asked) {
  const { OWN_VENDORS, ownKeyHoldings, ownKeyNeededError } = require('@librechat/api');
  const held = (await ownKeyHoldings(user.id)) ?? [];
  const mine = Object.entries(OWN_VENDORS).filter(([, vendor]) => held.includes(vendor.providerId));
  const named = mine.find(([, vendor]) => vendor.models.includes(asked));
  if (named) {
    return { provider: named[0], model: asked };
  }
  if (mine.length === 0) {
    throw ownKeyNeededError();
  }
  const [provider, vendor] = mine[0];
  return { provider, model: vendor.models[1] };
}

/** The agent of this turn of `req.user`'s. */
const outsiderTurnAgent = async (req) => {
  const { outsiderAgent } = require('~/server/services/ownAgents');
  return outsiderAgent(req, await chooseModel(req.user, req.body.model));
};

module.exports = { outsiderTurn, outsiderFiles, outsiderDelete, outsiderTurnAgent, chooseModel };
