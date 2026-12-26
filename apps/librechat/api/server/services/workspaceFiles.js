/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md. Product patch (docs/develop/head/files.md, "The Files page").
 *
 * What the Files page asks of the workspace service: the person's own view of every voice's folder. The service is at `TENANT_WORKSPACE_URL`
 * (rendered with `features.workspace`) behind `WORKSPACE_API_KEY`, and every call carries the signed identity of the signed-in person (audience
 * `workspace-files`, which only this module signs, and with NO voice claim: a missing voice never widens a call, the service refuses a voice on that
 * audience). The person is the verified session's (`req.user`), never anything the browser sent; the browser's own say is a path, and that is
 * cleaned here and judged again by the service. Nothing but those seven routes is asked.
 */
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('./tenantIdentity');

const AUDIENCE = 'workspace-files';
const MAX_PATH_CHARS = 1024;
const JSON_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 60_000;
/** The refusals the service names (`codeOf` in `person-http.mjs`) as the codes the page words; anything else is `refused`. */
const REFUSALS = new Set(['busy', 'taken', 'too_large', 'not_found', 'refused']);

/** A refusal or a failure with the status the route answers and the code the page words. */
class WorkspaceFilesError extends Error {
  constructor(status, code) {
    super(code);
    this.name = 'WorkspaceFilesError';
    this.status = status;
    this.code = code;
  }
}

/** Whether this deployment has a workspace to show: its address, its key, and the key the person's identity is signed with. */
function isWorkspaceFilesConfigured(env = process.env) {
  return (
    Boolean(env.TENANT_WORKSPACE_URL) &&
    Boolean(env.WORKSPACE_API_KEY) &&
    (env.VERA_IDENTITY_KEY ?? '').length >= 32
  );
}

/**
 * The path the browser named as the service wants it (relative, `/` between names), or `null` when it is not one: not a string, too long, a NUL or a
 * backslash in it, an absolute path or a `..`. An empty path is the top of the workspace. The service judges it again against the person's folders.
 * @param {unknown} value
 * @returns {string | null}
 */
function cleanPath(value) {
  if (value === undefined || value === '') {
    return '';
  }
  if (
    typeof value !== 'string' ||
    value.length > MAX_PATH_CHARS ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.startsWith('/')
  ) {
    return null;
  }
  const parts = value.split('/').filter((part) => part !== '' && part !== '.');
  return parts.includes('..') ? null : parts.join('/');
}

/**
 * One call to the workspace service as the person. Resolves to the answer's JSON, or for `bytes` the `{ buffer, type }` of the file.
 * Rejects with a `WorkspaceFilesError`: 503 when there is no workspace or the person cannot be signed, 502 when it cannot be reached.
 */
async function ask({
  user,
  route,
  method = 'GET',
  query,
  body,
  upload,
  bytes = false,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!isWorkspaceFilesConfigured(env)) {
    throw new WorkspaceFilesError(404, 'WORKSPACE_NOT_CONFIGURED');
  }
  const identity = identityHeaders(user, { aud: AUDIENCE, key: env.VERA_IDENTITY_KEY });
  if (Object.keys(identity).length === 0) {
    throw new WorkspaceFilesError(503, 'WORKSPACE_UNAVAILABLE');
  }
  const url = new URL(`${env.TENANT_WORKSPACE_URL.replace(/\/+$/, '')}/v1/person/${route}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    url.searchParams.set(name, value);
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${env.WORKSPACE_API_KEY}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(upload === undefined ? {} : { 'content-type': 'application/octet-stream' }),
        ...identity,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(upload === undefined ? {} : { body: upload }),
      signal: AbortSignal.timeout(bytes || upload ? FILE_TIMEOUT_MS : JSON_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn(
      `[workspace-files] the workspace service could not be reached: ${error?.message ?? error}`,
    );
    throw new WorkspaceFilesError(502, 'WORKSPACE_UNAVAILABLE');
  }
  if (response.ok) {
    if (bytes) {
      return {
        buffer: Buffer.from(await response.arrayBuffer()),
        type: String(response.headers.get('content-type') ?? 'application/octet-stream'),
      };
    }
    return response.json();
  }
  let refusal = {};
  try {
    refusal = await response.json();
  } catch {
    refusal = {};
  }
  if (response.status === 401 || response.status === 403) {
    logger.warn(
      `[workspace-files] the workspace service refused the head (${response.status}): ${String(refusal?.error ?? '')}`,
    );
    throw new WorkspaceFilesError(502, 'WORKSPACE_UNAVAILABLE');
  }
  if (response.status >= 500) {
    throw new WorkspaceFilesError(502, 'WORKSPACE_UNAVAILABLE');
  }
  const code = REFUSALS.has(refusal?.code) ? refusal.code : 'refused';
  throw new WorkspaceFilesError(response.status, `WORKSPACE_${code.toUpperCase()}`);
}

/** A folder's entries (`path` empty: the voices' folders). */
const listFolder = (user, path, deps) => ask({ ...deps, user, route: 'list', query: { path } });
/** One file's bytes and its type. */
const readFileBytes = (user, path, deps) =>
  ask({ ...deps, user, route: 'file', query: { path }, bytes: true });
/** The trashed items of every folder. */
const listTrash = (user, deps) => ask({ ...deps, user, route: 'trash' });
const moveEntry = (user, { from, to }, deps) =>
  ask({ ...deps, user, route: 'move', method: 'POST', body: { from, to } });
const deleteEntry = (user, { path }, deps) =>
  ask({ ...deps, user, route: 'delete', method: 'POST', body: { path } });
const restoreItem = (user, { id, voice }, deps) =>
  ask({ ...deps, user, route: 'restore', method: 'POST', body: { id, voice } });

/** A new file's bytes into a folder of one of the person's voices; a taken name is refused. */
const uploadFile = (user, path, upload, deps) =>
  ask({ ...deps, user, route: 'upload', method: 'POST', query: { path }, upload });

module.exports = {
  WorkspaceFilesError,
  isWorkspaceFilesConfigured,
  cleanPath,
  listFolder,
  readFileBytes,
  listTrash,
  moveEntry,
  deleteEntry,
  restoreItem,
  uploadFile,
};
