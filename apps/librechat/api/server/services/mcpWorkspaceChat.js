/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md. Product patch (docs/develop/head/tool-files.md, "Files between the chat and the workspace").
 *
 * The two ways a file crosses between the conversation and a voice's workspace folder without passing through the model. A server that declares
 * `workspaceChatFiles` (the workspace server, `BaseOptionsSchema`) has two tools the head carries out itself, because only the head reaches LibreChat's file
 * store: the service lists them so the model sees them, and answers that it does not run them.
 *
 *  - `workspace_save_attachment { file_id, path?, overwrite? }`: a file the person attached to this conversation (`mcpFileAttachments.js` decides whose and which
 *    conversation: only the person's own file, and only of this conversation) is read from the file store and put into the calling voice's folder with
 *    `POST /v1/put`, as the signed person and voice. The answer is the path, size, type and sha256 of what was saved, never the bytes.
 *  - `workspace_send_to_chat { path }`: a file of the voice's folder (`GET /v1/file`) becomes a file record owned by the person, the same record a `fileLinks`
 *    file is (`storeFile`), and is attached to the answer through the artifact key `createToolEndCallback` already attaches, so it shows under the answer with
 *    the download of every file of the conversation, for that person only.
 *
 * Both are capped at 25 MiB, the workspace's own cap for a file handed to a tool, and refuse with a message written for the model (`WorkspaceFileError`, which the
 * write receipt reads as a call that did not run).
 */
const path = require('node:path');
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('./tenantIdentity');
const { FILE_LINKS_ARTIFACT, storeFile, defaultDeps: fileLinkDeps } = require('./mcpFileLinks');
const {
  MAX_ATTACHED_BYTES,
  defaultDeps: attachmentDeps,
  findOwnFile,
  isInConversation,
  readOwnFile,
  ConversationFileError,
} = require('./mcpFileAttachments');
const {
  MAX_FILE_REF_BYTES,
  WorkspaceFileError,
  askWorkspace,
  formatBytes,
  voiceFor,
} = require('./mcpWorkspaceFiles');

const SAVE_ATTACHMENT = 'workspace_save_attachment';
const SEND_TO_CHAT = 'workspace_send_to_chat';
const PUT_TIMEOUT_MS = 60_000;

/** The tool of this feature a call names on a server that declares it, or null. */
function workspaceChatTool(serverConfig, toolName) {
  if (serverConfig?.workspaceChatFiles !== true) {
    return null;
  }
  return toolName === SAVE_ATTACHMENT || toolName === SEND_TO_CHAT ? toolName : null;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requirePerson(user, what) {
  if (typeof user?.id !== 'string' || user.id.length === 0) {
    throw new WorkspaceFileError(`no person is known for this call, so no file can be ${what}.`);
  }
}

function checkedArguments(toolArguments, allowed) {
  if (!isPlainObject(toolArguments)) {
    throw new WorkspaceFileError('the arguments must be an object.');
  }
  const unknown = Object.keys(toolArguments).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new WorkspaceFileError(
      `unknown argument(s): ${unknown.slice(0, 8).join(', ')}; allowed: ${allowed.join(', ')}.`,
    );
  }
  return toolArguments;
}

/** The service's answer to a put, as a refusal written for the model. */
function putFailure(status, reason, target) {
  if (status === 409) {
    return `"${target}" already exists in your workspace folder; pass overwrite: true to replace it (the old file goes to the trash), or choose another path.`;
  }
  if (status === 413) {
    return `the file is over the ${formatBytes(MAX_FILE_REF_BYTES)} a workspace file can be.`;
  }
  if (status === 507) {
    return `the person's workspace is full: ${reason || 'the storage quota is reached'}.`;
  }
  if (status === 401 || status === 403) {
    logger.warn(`[workspace-chat] the workspace service refused the head (${status}): ${reason}`);
    return `the workspace did not allow "${target}" to be written.`;
  }
  return `"${target}" could not be saved${reason ? ` (${reason})` : ` (the workspace answered ${status})`}.`;
}

/** Puts `buffer` into the voice's folder at `target`. @returns {Promise<object>} the service's `{ path, size, type, sha256, previousVersion? }` */
async function putToWorkspace({ buffer, target, overwrite, user, voice, env, fetchImpl }) {
  const base = env.TENANT_WORKSPACE_URL;
  const key = env.WORKSPACE_API_KEY;
  if (!base || !key) {
    throw new WorkspaceFileError('this installation has no workspace to save a file into.');
  }
  const identity = identityHeaders(user, { aud: 'workspace', voice, key: env.VERA_IDENTITY_KEY });
  if (Object.keys(identity).length === 0) {
    throw new WorkspaceFileError(
      'the person of this call could not be identified, so no file was saved.',
    );
  }
  const query = new URLSearchParams({ path: target, ...(overwrite ? { overwrite: '1' } : {}) });
  let response;
  try {
    response = await fetchImpl(`${base.replace(/\/+$/, '')}/v1/put?${query}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/octet-stream',
        ...identity,
      },
      body: buffer,
      signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn(`[workspace-chat] the workspace service could not be reached: ${error?.message}`);
    throw new WorkspaceFileError(
      `the workspace could not be reached, so "${target}" was not saved.`,
    );
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok || body?.ok !== true) {
    throw new WorkspaceFileError(putFailure(response.status, String(body?.error ?? ''), target));
  }
  return body;
}

/**
 * Saves a file of the conversation into the calling voice's folder.
 *
 * @param {object} params
 * @param {unknown} params.toolArguments `{ file_id, path?, overwrite? }`
 * @param {{ id: string, email?: string, tenantId?: string }} params.user the person the call runs for
 * @param {string} [params.conversationId] only this conversation's files are saved
 * @param {Array<{ file_id?: string }>} [params.requestFiles] what the person attached to the turn being answered
 * @param {() => Promise<object | undefined>} [params.getAppConfig]
 * @param {string} [params.agentId] the agent whose tool makes the call: its voice's folder is written
 * @returns {Promise<[string, undefined]>}
 */
async function saveAttachmentToWorkspace({
  toolArguments,
  user,
  conversationId,
  requestFiles,
  getAppConfig,
  agentId,
  env = process.env,
  fetchImpl = fetch,
  deps = attachmentDeps(),
}) {
  const args = checkedArguments(toolArguments, ['file_id', 'path', 'overwrite']);
  requirePerson(user, 'saved');
  if (typeof args.file_id !== 'string' || args.file_id.trim() === '') {
    throw new WorkspaceFileError('file_id must be the id of a file of this conversation.');
  }
  if (args.path !== undefined && (typeof args.path !== 'string' || args.path.trim() === '')) {
    throw new WorkspaceFileError('path must be a path in your workspace folder.');
  }
  const voice = voiceFor(agentId, 'workspace_save_attachment', env);
  const fileId = args.file_id.trim();
  const own = await findOwnFile(fileId, user, deps);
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
    throw new WorkspaceFileError(
      `no file of this conversation has the id "${fileId}". Use the id written under the message the person attached it to.`,
    );
  }
  const label = `"${file.filename}"`;
  if (typeof file.bytes === 'number' && file.bytes > MAX_FILE_REF_BYTES) {
    throw new WorkspaceFileError(
      `${label} is ${formatBytes(file.bytes)}, over the ${formatBytes(MAX_FILE_REF_BYTES)} a workspace file can be, so it was not saved.`,
    );
  }
  let buffer;
  try {
    buffer = await readOwnFile(file, {
      user,
      getAppConfig,
      maxBytes: MAX_ATTACHED_BYTES,
      label,
      deps,
    });
  } catch (error) {
    if (error instanceof ConversationFileError) {
      throw new WorkspaceFileError(error.message);
    }
    throw error;
  }
  const target = typeof args.path === 'string' ? args.path : file.filename;
  const saved = await putToWorkspace({
    buffer,
    target,
    overwrite: args.overwrite === true,
    user,
    voice,
    env,
    fetchImpl,
  });
  const { ok: _ok, ...answer } = saved;
  return [JSON.stringify(answer, null, 2), undefined];
}

/**
 * Hands a file of the calling voice's folder to the person as an attachment of the answer.
 *
 * @param {object} params
 * @param {unknown} params.toolArguments `{ path }`
 * @param {{ id: string, email?: string, tenantId?: string }} params.user the person the file is for: the record is theirs and nobody else's
 * @param {string} [params.conversationId]
 * @param {object} [params.appConfig] picks the file strategy the record is stored under
 * @param {string} [params.agentId] the agent whose tool makes the call: its voice's folder is read
 * @returns {Promise<[string, object]>} the note for the model and the artifact `createToolEndCallback` attaches
 */
async function sendWorkspaceFileToChat({
  toolArguments,
  user,
  conversationId,
  appConfig,
  agentId,
  env = process.env,
  fetchImpl = fetch,
  deps = fileLinkDeps(),
}) {
  const args = checkedArguments(toolArguments, ['path']);
  requirePerson(user, 'sent');
  if (typeof args.path !== 'string' || args.path.trim() === '') {
    throw new WorkspaceFileError('path must be the path of a file in your workspace folder.');
  }
  const voice = voiceFor(agentId, 'path', env);
  const response = await askWorkspace({
    what: 'file',
    path: args.path,
    user,
    voice,
    label: 'path',
    env,
    fetchImpl,
  });
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_FILE_REF_BYTES) {
    throw new WorkspaceFileError(
      `"${args.path}" is ${formatBytes(declared)}, over the ${formatBytes(MAX_FILE_REF_BYTES)} a file can be to reach the chat.`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_FILE_REF_BYTES) {
    throw new WorkspaceFileError(
      `"${args.path}" is ${formatBytes(buffer.length)}, over the ${formatBytes(MAX_FILE_REF_BYTES)} a file can be to reach the chat.`,
    );
  }
  if (buffer.length === 0) {
    throw new WorkspaceFileError(`"${args.path}" is empty, so there is nothing to hand over.`);
  }
  const name = path.posix.basename(args.path.replace(/\\/g, '/'));
  const served = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const sniffed = await deps.determineFileType(buffer, true);
  const mimeType =
    sniffed?.mime ??
    (served && served !== 'application/octet-stream' ? served : null) ??
    deps.mimeFromName(name) ??
    'application/octet-stream';
  let file;
  try {
    file = await storeFile({
      buffer,
      name,
      mimeType,
      user,
      appConfig,
      conversationId,
      deps,
      picture: true,
    });
  } catch (error) {
    logger.warn(
      `[workspace-chat] "${args.path}" could not be stored for the chat: ${error?.message}`,
    );
    throw new WorkspaceFileError(
      `"${args.path}" could not be added to the chat: it could not be stored.`,
    );
  }
  return [
    `["${name}" (${mimeType}, ${formatBytes(buffer.length)}) from your workspace was handed to the person: it shows under your answer (a picture as the picture itself, any other file with a download). It is a file of the conversation with file_id "${file.file_id}".]`,
    { [FILE_LINKS_ARTIFACT]: [file] },
  ];
}

/** Carries out `tool` (a name `workspaceChatTool` returned) for one call. */
function runWorkspaceChatTool(tool, params) {
  return tool === SAVE_ATTACHMENT
    ? saveAttachmentToWorkspace(params)
    : sendWorkspaceFileToChat(params);
}

module.exports = {
  SAVE_ATTACHMENT,
  SEND_TO_CHAT,
  workspaceChatTool,
  runWorkspaceChatTool,
  saveAttachmentToWorkspace,
  sendWorkspaceFileToChat,
};
