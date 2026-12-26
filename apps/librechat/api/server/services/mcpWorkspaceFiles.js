/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md. Product patch (docs/develop/head/tool-files.md, "A workspace file handed to a tool").
 *
 * A server that declares `fileRefs` (the tenant file's `servers[].fileRefs`, rendered into `mcpServers.<name>.fileRefs`) names arguments of
 * its tools that take the bytes of a file. The model writes `{ "workspace_path": "<path>" }` there, a file of the calling voice's folder in
 * the person's workspace, and right before the call leaves the head replaces it with the bytes in the argument's shape (standard base64),
 * so a file reaches Drive, a mail or a page without passing through the model.
 *
 *  - The bytes are read from the workspace service as the person and the voice: the head signs the identity (audience `workspace`, the
 *    `voice` claim of the agent whose tool makes the call), and the service reads from that voice's folder only. No argument names a
 *    person or a voice, and a path that leaves the folder is refused there.
 *  - The call is refused, never sent without the file, when the path is not a plain reference, the voice has no folder, the file is not
 *    there or is over 25 MiB, or the files of one call together pass it.
 *  - The model's arguments are what the stored message, the approval card, the write receipt and the ledger see: the bytes exist only in the
 *    request to the server (this runs inside `callUpstream`, on a copy of the arguments).
 *  - `sha256` and `mimeType`, when the declaration names them, are other arguments of the same tool the head fills in from the bytes it read:
 *    the checksum always (a value the model wrote could only disagree), the media type when the model gave none.
 *  - A model sometimes writes the reference as a JSON string, `"{\"workspace_path\": \"<path>\"}"`, because the argument also takes a string and
 *    it wrote the object into that (LOR-1386). That string is read as the reference it spells, and only that: it must start with `{`, parse as
 *    JSON, and be an object with the reference key and no other. Any other string, base64 included, is a value the model meant and is never parsed.
 */
const { createHash } = require('node:crypto');
const { logger } = require('@librechat/data-schemas');
const { identityHeaders, voiceOfAgent } = require('./tenantIdentity');

/** The key a model writes to name a file of its folder; the same word the catalog tells it (`packages/api/src/mcp/fileRefs.ts`). */
const WORKSPACE_PATH_KEY = 'workspace_path';

/** The files of one call together, held in memory as bytes and again as base64. The workspace service's own cap for one file. */
const MAX_FILE_REF_BYTES = 25 * 1024 * 1024;

const READ_TIMEOUT_MS = 60_000;

/** A refusal whose message is written for the model; the call never left the head. */
class WorkspaceFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkspaceFileError';
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An argument the model filled with a workspace path rather than with bytes. */
function isReference(value) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, WORKSPACE_PATH_KEY);
}

/**
 * The reference an argument holds, as the object `{ "workspace_path": ... }`: the argument itself when the model wrote the object, the object a
 * JSON string spells when the model wrote that, and null for anything else (a string that is not exactly such an object is left as it is).
 */
function referenceOf(value) {
  if (isReference(value)) {
    return value;
  }
  if (typeof value !== 'string' || !value.startsWith('{')) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return isReference(parsed) && Object.keys(parsed).length === 1 ? parsed : null;
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What a server's `fileRefs` declare for one tool, or null when there is none.
 * @param {{ fileRefs?: Array<{ tool: string, argument: string, shape: string, sha256?: string, mimeType?: string }> } | null | undefined} serverConfig
 * @param {string} toolName the tool as the server names it
 */
function fileRefsFor(serverConfig, toolName) {
  const declared = serverConfig?.fileRefs;
  if (!Array.isArray(declared)) {
    return null;
  }
  const mine = declared.filter((ref) => ref?.tool === toolName && ref.shape === 'base64');
  return mine.length > 0 ? mine : null;
}

/** The path a reference names, or a refusal that says what shape is expected. */
function pathOf(reference, label) {
  const keys = Object.keys(reference);
  if (keys.length !== 1) {
    throw new WorkspaceFileError(
      `${label} takes only {"${WORKSPACE_PATH_KEY}": "<path>"}, not ${keys.filter((key) => key !== WORKSPACE_PATH_KEY).join(', ')} beside it.`,
    );
  }
  const path = reference[WORKSPACE_PATH_KEY];
  if (typeof path !== 'string' || path.trim() === '') {
    throw new WorkspaceFileError(
      `${label}: ${WORKSPACE_PATH_KEY} must be the path of a file in your workspace folder.`,
    );
  }
  return path;
}

/**
 * Asks the workspace service for one of the voice's files. `what` is `file` (the bytes) or `file/stat` (name, type and size).
 * @returns {Promise<Response>} an answer that is 200, or a `WorkspaceFileError` written for the model
 */
async function askWorkspace({ what, path, user, voice, label, env, fetchImpl }) {
  const base = env.TENANT_WORKSPACE_URL;
  const key = env.WORKSPACE_API_KEY;
  if (!base || !key) {
    throw new WorkspaceFileError(
      `${label}: this installation has no workspace to read a file from.`,
    );
  }
  const identity = identityHeaders(user, { aud: 'workspace', voice, key: env.VERA_IDENTITY_KEY });
  if (Object.keys(identity).length === 0) {
    throw new WorkspaceFileError(
      `${label}: the person of this call could not be identified, so no file was read.`,
    );
  }
  let response;
  try {
    response = await fetchImpl(
      `${base.replace(/\/+$/, '')}/v1/${what}?path=${encodeURIComponent(path)}`,
      {
        headers: { authorization: `Bearer ${key}`, ...identity },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      },
    );
  } catch (error) {
    logger.warn(
      `[workspace-files] the workspace service could not be reached: ${error?.message ?? error}`,
    );
    throw new WorkspaceFileError(
      `${label}: the workspace could not be reached, so "${path}" was not read.`,
    );
  }
  if (response.ok) {
    return response;
  }
  let reason = '';
  try {
    reason = String((await response.json())?.error ?? '');
  } catch {
    reason = '';
  }
  if (response.status === 404) {
    throw new WorkspaceFileError(`${label}: "${path}" is not in your workspace folder.`);
  }
  if (response.status === 401 || response.status === 403) {
    logger.warn(
      `[workspace-files] the workspace service refused the head (${response.status}): ${reason}`,
    );
    throw new WorkspaceFileError(`${label}: the workspace did not allow "${path}" to be read.`);
  }
  throw new WorkspaceFileError(
    `${label}: "${path}" could not be read${reason ? ` (${reason})` : ` (the workspace answered ${response.status})`}.`,
  );
}

/** The voice whose folder a call reads from: the agent whose tool makes it, never an argument. */
function voiceFor(agentId, label, env) {
  const voice = voiceOfAgent(agentId, env);
  if (voice === undefined) {
    throw new WorkspaceFileError(
      `${label}: this call is not made by a voice, so it has no workspace folder to read from.`,
    );
  }
  return voice;
}

/**
 * The call's arguments with every `{ "workspace_path": ... }` the declaration names (written as the object or as a JSON string spelling it)
 * replaced by the file's bytes, or the arguments untouched when none of them is such a reference.
 *
 * @param {object} params
 * @param {unknown} params.toolArguments what the model wrote
 * @param {Array<{ argument: string, sha256?: string, mimeType?: string }> | null} params.refs `fileRefsFor` of the server and tool
 * @param {{ id: string, email?: string }} params.user the person the call runs for
 * @param {string} [params.agentId] the agent whose tool makes the call
 * @returns {Promise<unknown>}
 */
async function attachWorkspaceFiles({
  toolArguments,
  refs,
  user,
  agentId,
  expected = [],
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!refs || !isPlainObject(toolArguments)) {
    return toolArguments;
  }
  const named = refs.filter((ref) => referenceOf(toolArguments[ref.argument]) !== null);
  if (named.length === 0) {
    return toolArguments;
  }
  if (typeof user?.id !== 'string' || user.id.length === 0) {
    throw new WorkspaceFileError('no person is known for this call, so no file can be read.');
  }
  const next = { ...toolArguments };
  let total = 0;
  for (const ref of named) {
    const label = `${ref.argument}`;
    const path = pathOf(referenceOf(toolArguments[ref.argument]), label);
    const voice = voiceFor(agentId, label, env);
    const response = await askWorkspace({
      what: 'file',
      path,
      user,
      voice,
      label,
      env,
      fetchImpl,
    });
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && total + declared > MAX_FILE_REF_BYTES) {
      throw new WorkspaceFileError(
        `${label}: "${path}" would take the files of this call past ${formatBytes(MAX_FILE_REF_BYTES)}.`,
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    total += buffer.length;
    if (total > MAX_FILE_REF_BYTES) {
      throw new WorkspaceFileError(
        `${label}: "${path}" would take the files of this call past ${formatBytes(MAX_FILE_REF_BYTES)}.`,
      );
    }
    const digest = createHash('sha256').update(buffer).digest('hex');
    for (const want of expected) {
      if (want.argument === ref.argument && want.path === path && want.sha256 !== digest) {
        throw new WorkspaceFileError(
          want.source === 'card'
            ? `${label}: "${path}" changed after the approval card showed it (the card showed sha256 ${want.sha256.slice(0, 12)}, the file is now ${digest.slice(0, 12)}), so nothing was sent. Ask again so the person can approve the file as it is now.`
            : `${label}: "${path}" changed while the call was being prepared (sha256 ${want.sha256.slice(0, 12)}, then ${digest.slice(0, 12)}), so nothing was sent. Try again.`,
        );
      }
    }
    next[ref.argument] = buffer.toString('base64');
    if (ref.sha256 != null) {
      next[ref.sha256] = digest;
    }
    if (ref.mimeType != null) {
      const given = next[ref.mimeType];
      if (typeof given !== 'string' || given.trim() === '') {
        next[ref.mimeType] = response.headers.get('content-type') || 'application/octet-stream';
      }
    }
  }
  return next;
}

/**
 * What the approval card shows of the files a call would send: for each reference, the file's name, type and size read from the workspace
 * (no bytes), or why it cannot be read. Never throws: a card with no file facts is still a card.
 *
 * @returns {Promise<Array<{ argument: string, path: string, name?: string, type?: string, sizeBytes?: number, error?: string }>>}
 */
async function describeWorkspaceFiles({
  toolArguments,
  refs,
  user,
  agentId,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!refs || !isPlainObject(toolArguments)) {
    return [];
  }
  const out = [];
  for (const ref of refs) {
    const value = referenceOf(toolArguments[ref.argument]);
    if (value === null) {
      continue;
    }
    const path = typeof value[WORKSPACE_PATH_KEY] === 'string' ? value[WORKSPACE_PATH_KEY] : '';
    try {
      const checked = pathOf(value, ref.argument);
      const response = await askWorkspace({
        what: 'file/stat',
        path: checked,
        user,
        voice: voiceFor(agentId, ref.argument, env),
        label: ref.argument,
        env,
        fetchImpl,
      });
      const stat = await response.json();
      out.push({
        argument: ref.argument,
        path: checked,
        name: String(stat.name ?? checked),
        type: String(stat.type ?? ''),
        sizeBytes: Number(stat.size),
        modifiedAt: String(stat.modifiedAt ?? ''),
        sha256: String(stat.sha256 ?? ''),
      });
    } catch (error) {
      out.push({
        argument: ref.argument,
        path: path.slice(0, 256),
        error:
          error instanceof WorkspaceFileError ? error.message : 'the file could not be checked',
      });
    }
  }
  return out;
}

/** Whether an agent holds a tool: it lists the key, or mounts the whole server the key belongs to, or loaded the definition (a deferred tool). */
function holdsTool(agent, name, wholeServerKeys) {
  const tools = Array.isArray(agent?.tools) ? agent.tools : [];
  if (tools.includes(name) || tools.some((tool) => wholeServerKeys.has(tool))) {
    return true;
  }
  if (agent?.toolRegistry instanceof Map && agent.toolRegistry.has(name)) {
    return true;
  }
  return (
    Array.isArray(agent?.toolDefinitions) && agent.toolDefinitions.some((def) => def?.name === name)
  );
}

/**
 * The agent that owns a paused call, as far as the tool's name tells: the agents of the run that hold it, reduced to the voices they are. One
 * voice (whichever of its agents holds the tool) owns it; none, or several voices that all hold it, is not known, and null is returned rather than
 * a guess, because the card would then show the file of another voice's folder.
 *
 * @returns {string | null} an agent id of that one voice
 */
function owningAgentId({ name, wholeServerKeys, agents, env }) {
  const voices = new Map();
  for (const agent of agents ?? []) {
    if (typeof agent?.id !== 'string' || !holdsTool(agent, name, wholeServerKeys)) {
      continue;
    }
    const voice = voiceOfAgent(agent.id, env);
    if (voice !== undefined && !voices.has(voice)) {
      voices.set(voice, agent.id);
    }
  }
  return voices.size === 1 ? [...voices.values()][0] : null;
}

/**
 * The agent that made the calls of a pause when the SDK says so: a call a subagent makes is paused through the parent conversation, and the
 * payload then names the child agent that owns it (`subagent.agent_id`, the same id the tool is later created and run with). The parent
 * chat voice, or any other agent of the run that holds the tool, is not that agent, so it is never used in its place.
 *
 * @returns {string | null} the id of the subagent that owns the pause, or null for a call of the run's own graph
 */
function subagentOwnerId(payload) {
  const id = payload?.subagent?.agent_id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** The subagent as the owner of a folder: itself when it is a voice, null when it is no voice (nothing to read, and nobody else's folder is). */
function subagentVoiceOwner(subagentId, env) {
  return voiceOfAgent(subagentId, env) === undefined ? null : subagentId;
}

/**
 * The approval payload with, on each request that writes a workspace path where a tool takes a file, what the head will read for it:
 * `files: [{ argument, path, name, type, sizeBytes, modifiedAt, sha256 }]` (`error` when the file cannot be read, `unverified` when the voice that owns the call
 * is not known, so no folder was looked in; a pause bridged from a subagent names that subagent, and its voice is the one read), so the card names the file, its size and the start of its digest, which the send is held to, and
 * never holds the bytes. The `arguments` are not touched, so what the person approves and what the receipt binds is what the model wrote. A
 * payload with no such request is returned as it was; nothing here throws.
 *
 * @param {object} params
 * @param {{ type?: string, action_requests?: Array<{ name: string, arguments: unknown }> }} params.payload
 * @param {{ id: string, email?: string }} params.user
 * @param {Array<{ id: string, tools?: unknown[] }>} params.agents the agents the run can reach: the voice of the one that owns each tool call is the one whose folder is read
 * @param {() => Promise<Record<string, { fileRefs?: object[] }> | undefined>} params.getServerConfigs the servers of this person, by name
 * @param {string} params.wholeServerPrefix `${Constants.mcp_all}${Constants.mcp_delimiter}`, the start of a key that mounts a whole server
 * @param {string} params.delimiter `Constants.mcp_delimiter`, which joins a tool and its server in a key
 * @param {(name: string) => string} params.normalizeServerName how a server's name is spelled in a key
 */
async function describeApprovalFiles({
  payload,
  user,
  agents,
  getServerConfigs,
  delimiter,
  wholeServerPrefix,
  normalizeServerName,
  env = process.env,
  fetchImpl = fetch,
}) {
  try {
    if (payload?.type !== 'tool_approval' || !Array.isArray(payload.action_requests)) {
      return payload;
    }
    const mentions = (request) => {
      let args = request?.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          return false;
        }
      }
      return (
        isPlainObject(args) && Object.values(args).some((value) => referenceOf(value) !== null)
      );
    };
    if (!payload.action_requests.some(mentions)) {
      return payload;
    }
    const servers = (await getServerConfigs()) ?? {};
    const subagentId = subagentOwnerId(payload);
    const requests = [];
    for (const request of payload.action_requests) {
      if (!mentions(request)) {
        requests.push(request);
        continue;
      }
      const args =
        typeof request.arguments === 'string' ? JSON.parse(request.arguments) : request.arguments;
      const refs = [];
      let wholeServerKeys = null;
      for (const [serverName, config] of Object.entries(servers)) {
        for (const ref of config?.fileRefs ?? []) {
          if (request.name === `${ref.tool}${delimiter}${normalizeServerName(serverName)}`) {
            refs.push(ref);
            wholeServerKeys ??= new Set(
              [serverName, normalizeServerName(serverName)].map((n) => `${wholeServerPrefix}${n}`),
            );
          }
        }
      }
      if (refs.length === 0) {
        requests.push(request);
        continue;
      }
      /**
       * Whose folder the call will read is the voice of the agent that makes it. A subagent's call is made by the subagent the SDK names (an agent
       * that is no voice owns no folder to read): the parent chat voice, or another voice of the run that holds the tool too, is not asked, since the
       * card would then read nobody's folder or another's. Any other call is the one voice of the run's agents that hold the tool; where that is not
       * one voice, the card says it did not check.
       */
      const owner =
        subagentId === null
          ? owningAgentId({ name: request.name, wholeServerKeys, agents, env })
          : subagentVoiceOwner(subagentId, env);
      const files =
        owner === null
          ? refs.flatMap((ref) => {
              const reference = referenceOf(args[ref.argument]);
              return reference === null
                ? []
                : [
                    {
                      argument: ref.argument,
                      path: String(reference[WORKSPACE_PATH_KEY] ?? '').slice(0, 256),
                      unverified: true,
                    },
                  ];
            })
          : await describeWorkspaceFiles({
              toolArguments: args,
              refs,
              user,
              agentId: owner,
              env,
              fetchImpl,
            });
      requests.push(files.length > 0 ? { ...request, files } : request);
    }
    return { ...payload, action_requests: requests };
  } catch (error) {
    logger.warn(
      `[workspace-files] the approval card could not name the files: ${error?.message ?? error}`,
    );
    return payload;
  }
}

module.exports = {
  describeApprovalFiles,
  owningAgentId,
  WORKSPACE_PATH_KEY,
  MAX_FILE_REF_BYTES,
  WorkspaceFileError,
  askWorkspace,
  voiceFor,
  attachWorkspaceFiles,
  describeWorkspaceFiles,
  fileRefsFor,
  formatBytes,
};
