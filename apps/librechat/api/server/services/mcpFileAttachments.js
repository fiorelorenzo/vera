/**
 * Product patch (docs/develop/head/tool-files.md, "A file of the conversation sent by a tool"): the other half
 * of `mcpFileLinks.js`. A server that declares `fileLinks` hands files back by a link only it can
 * open, and the head turns each into a file of the conversation, so the model never holds a link it
 * could pass back. This is how it passes the file back instead: an entry of the call's `attachments`
 * written as `{ "file_id": "<id>" }` is replaced, right before the call leaves the head, by the
 * file's own bytes in the shape workspace-mcp reads (`content` in standard base64, `filename`,
 * `mime_type`), so a mail can carry a Drive file, a mail attachment or a file the person attached.
 *
 *  - Only a file the requesting person owns (and of their tenant) and that belongs to this
 *    conversation is read: a tool brought it in here, or the person attached it to this turn or to
 *    an earlier message of it. Any other id is "not found", the same answer as an id that does not
 *    exist, so a mail or a page the model reads cannot have it send an older file by its id.
 *  - The call is refused, never sent without the file, when an id is unknown, the file cannot be read,
 *    or the files together pass the size cap.
 *  - The model's arguments are what the approval card, the write receipt and the ledger see; the
 *    bytes exist only in the request to the server.
 */
const { logger } = require('@librechat/data-schemas');

/** The files of one call together, held in memory and sent as base64 (Gmail's own cap is 25 MB). */
const MAX_ATTACHED_BYTES = 25 * 1024 * 1024;

/** A refusal whose message is written for the model; the call never left the head. */
class ConversationFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConversationFileError';
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReference(entry) {
  return isPlainObject(entry) && Object.prototype.hasOwnProperty.call(entry, 'file_id');
}

function formatMegabytes(bytes) {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function defaultDeps() {
  const { FileSources } = require('librechat-data-provider');
  const db = require('~/models');
  const { getStrategyFunctions } = require('~/server/services/Files/strategies');
  return {
    FileSources,
    getFiles: db.getFiles,
    getMessages: db.getMessages,
    getStrategyFunctions,
  };
}

/** The person's own record for `fileId`, or null: another person's file is not found. */
async function findOwnFile(fileId, user, deps) {
  const [file] = (await deps.getFiles({ file_id: fileId, user: user.id })) ?? [];
  if (!file) {
    return null;
  }
  const fileTenant = file.tenantId == null ? null : String(file.tenantId);
  const userTenant = user.tenantId == null ? null : String(user.tenantId);
  if (fileTenant !== null && fileTenant !== userTenant) {
    return null;
  }
  return file;
}

/**
 * Whether the file belongs to this conversation: a tool brought it in here (its record names the
 * conversation), the person attached it to the message this turn answers, or a message of the
 * conversation lists it. A file of another conversation is not found, so a page or a mail the
 * model reads cannot have it send an older file of the person's by guessing or recalling an id.
 */
async function isInConversation(file, { user, conversationId, requestFileIds, deps }) {
  if (typeof conversationId !== 'string' || conversationId.length === 0) {
    return false;
  }
  if (file.conversationId === conversationId || requestFileIds?.has(file.file_id)) {
    return true;
  }
  const listed = await deps.getMessages(
    {
      conversationId,
      user: user.id,
      $or: [{ 'files.file_id': file.file_id }, { 'attachments.file_id': file.file_id }],
    },
    '_id',
    { limit: 1, sort: false },
  );
  return Array.isArray(listed) && listed.length > 0;
}

async function readStream(stream, maxBytes, label) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      stream.destroy?.();
      throw new ConversationFileError(
        `${label} is larger than what one call can carry (${formatMegabytes(MAX_ATTACHED_BYTES)} for all its files together).`,
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** The bytes of a stored file, read the way the download route reads them. */
async function readOwnFile(file, { user, getAppConfig, maxBytes, label, deps }) {
  if (typeof file.bytes === 'number' && file.bytes > maxBytes) {
    throw new ConversationFileError(
      `${label} is larger than what one call can carry (${formatMegabytes(MAX_ATTACHED_BYTES)} for all its files together).`,
    );
  }
  if (file.source === deps.FileSources.text) {
    /** `getFiles` leaves `text` out by default, so the record is read again for it. */
    const [withText] = (await deps.getFiles({ _id: file._id }, null, { text: 1 })) ?? [];
    const buffer = Buffer.from(withText?.text ?? '', 'utf8');
    if (buffer.length > maxBytes) {
      throw new ConversationFileError(`${label} is larger than what one call can carry.`);
    }
    return buffer;
  }
  const { getDownloadStream } = deps.getStrategyFunctions(file.source) ?? {};
  if (typeof getDownloadStream !== 'function') {
    throw new ConversationFileError(`${label} is stored where this assistant cannot read it back.`);
  }
  try {
    const stream = await getDownloadStream({ user, config: await getAppConfig?.() }, file.filepath);
    return await readStream(stream, maxBytes, label);
  } catch (error) {
    if (error instanceof ConversationFileError) {
      throw error;
    }
    logger.warn(`[mcpFileAttachments] Reading ${file.file_id} failed: ${error?.message}`);
    throw new ConversationFileError(`${label} could not be read from storage.`);
  }
}

/**
 * The call's arguments with every `{ "file_id": ... }` attachment replaced by the file itself, or
 * the arguments untouched when the server declares no `fileLinks` or names no such file.
 *
 * @param {object} params
 * @param {unknown} params.toolArguments
 * @param {object | null} params.plan What `fileLinkPlan` made of the server's config
 * @param {{ id: string, tenantId?: string }} params.user The person the call runs for
 * @param {string} [params.conversationId] The conversation the call runs in; only its files are sent
 * @param {Array<{ file_id?: string }>} [params.requestFiles] What the person attached to this turn
 * @param {() => Promise<object | undefined>} [params.getAppConfig] Read only when a file is attached
 * @returns {Promise<unknown>}
 */
async function attachConversationFiles({
  toolArguments,
  plan,
  user,
  conversationId,
  requestFiles,
  getAppConfig,
  deps = defaultDeps(),
}) {
  if (!plan || !isPlainObject(toolArguments) || !Array.isArray(toolArguments.attachments)) {
    return toolArguments;
  }
  if (!toolArguments.attachments.some(isReference)) {
    return toolArguments;
  }
  if (typeof user?.id !== 'string' || user.id.length === 0) {
    throw new ConversationFileError(
      'no person is known for this call, so no file can be attached.',
    );
  }

  const attachments = [];
  let total = 0;
  for (const [index, entry] of toolArguments.attachments.entries()) {
    if (!isReference(entry)) {
      attachments.push(entry);
      continue;
    }
    const label = `attachments[${index}]`;
    const { file_id: fileId, ...rest } = entry;
    if (typeof fileId !== 'string' || fileId.trim() === '') {
      throw new ConversationFileError(
        `${label}: file_id must be the id of a file of this conversation.`,
      );
    }
    const mixed = ['url', 'path', 'content'].find((key) =>
      Object.prototype.hasOwnProperty.call(rest, key),
    );
    if (mixed) {
      throw new ConversationFileError(
        `${label} names a file of this conversation and also "${mixed}": give only {"file_id": "<id>"}.`,
      );
    }
    const own = await findOwnFile(fileId.trim(), user, deps);
    const file =
      own &&
      (await isInConversation(own, {
        user,
        conversationId,
        requestFileIds: new Set(
          (requestFiles ?? []).map((requestFile) => requestFile?.file_id).filter(Boolean),
        ),
        deps,
      }))
        ? own
        : null;
    if (!file) {
      throw new ConversationFileError(
        `${label}: no file of this conversation has the id "${fileId}". Use the id written in the file's note.`,
      );
    }
    const buffer = await readOwnFile(file, {
      user,
      getAppConfig,
      maxBytes: MAX_ATTACHED_BYTES - total,
      label: `${label} ("${file.filename}")`,
      deps,
    });
    total += buffer.length;
    attachments.push({
      ...rest,
      filename:
        typeof rest.filename === 'string' && rest.filename.trim() ? rest.filename : file.filename,
      mime_type:
        typeof rest.mime_type === 'string' && rest.mime_type.trim()
          ? rest.mime_type
          : file.type || 'application/octet-stream',
      content: buffer.toString('base64'),
    });
  }
  return { ...toolArguments, attachments };
}

/**
 * The line the model reads under a message the person attached files to: each file's name, type
 * and id, so it can send one on with `attachments: [{ "file_id": ... }]`. The files reach
 * the model as they always did; this only names them. Null when no file has an id.
 *
 * @param {Array<{ file_id?: string, filename?: string, type?: string }>} attachments
 * @returns {string | null}
 */
function attachedFilesNote(attachments) {
  const rows = (attachments ?? [])
    .filter((file) => typeof file?.file_id === 'string' && file.file_id.length > 0)
    .map(
      (file) =>
        `- "${String(file.filename ?? 'file').replace(/["\r\n]/g, ' ')}" (${file.type || 'unknown type'}): file_id "${file.file_id}"`,
    );
  if (rows.length === 0) {
    return null;
  }
  return `[Files the person attached to this message. Each is a file of the conversation: to send one with a tool call that takes attachments (a mail draft or a mail), put {"file_id": "<its id>"} in that call's attachments.\n${rows.join('\n')}]`;
}

module.exports = {
  MAX_ATTACHED_BYTES,
  defaultDeps,
  findOwnFile,
  isInConversation,
  readOwnFile,
  ConversationFileError,
  attachConversationFiles,
  attachedFilesNote,
};
