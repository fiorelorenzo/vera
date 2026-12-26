const { logger } = require('@librechat/data-schemas');
const {
  memoryTarget,
  mayRemoveFrom,
  MemoryUnavailableError,
} = require('~/server/services/memoryBrowser');

/**
 * Product patch: removing a memory from the memory page (docs/develop/head/memory.md, "The memory page").
 *
 * A removal is never a delete. It is the memory gate's own invalidation, the one the cleanup uses (`PATCH /memories/<id>` with `state`
 * `invalidated`, docs/develop/servers/hindsight.md, "Cleaning an archive"): Hindsight moves the row out of recall and keeps it, and `state: valid` puts it
 * back. The bank is the session's (`memoryTarget`), never a parameter, so a memory of another person is a 404 here; the group archive is an
 * administrator's. The reason Hindsight stores with the invalidation names who removed it, and the head logs the same line with the time.
 */

const REQUEST_TIMEOUT_MS = 8000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ARCHIVES = ['mine', 'group'];

class MemoryRemovalError extends Error {
  /** @param {number} status the HTTP status the route answers @param {string} code */
  constructor(status, code) {
    super(code);
    this.name = 'MemoryRemovalError';
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {'remove'|'restore'} action
 * @param {{ id: string, archive: 'mine'|'group', user: object, now?: () => Date }} args
 * @returns {Promise<{ id: string, archive: string, state: 'invalidated'|'valid', at: string }>}
 */
async function changeMemoryState(action, { id, archive, user, now = () => new Date() }) {
  if (!ARCHIVES.includes(archive) || !SAFE_ID.test(id ?? '')) {
    throw new MemoryRemovalError(400, 'INVALID_MEMORY_REMOVAL');
  }
  if (!mayRemoveFrom(archive, user)) {
    throw new MemoryRemovalError(403, 'MEMORY_REMOVAL_FORBIDDEN');
  }
  const target = memoryTarget(user, archive);
  if (target == null) {
    throw new MemoryRemovalError(404, 'MEMORY_NOT_CONFIGURED');
  }
  const at = now().toISOString();
  const state = action === 'remove' ? 'invalidated' : 'valid';
  const body =
    action === 'remove'
      ? { state, reason: `removed by ${user.id} from the memory page` }
      : { state, reason: `restored by ${user.id} from the memory page` };
  let response;
  try {
    response = await fetch(`${target.url}/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${target.key}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryUnavailableError(`memory request failed: ${error.name}`);
  }
  if (response.status === 404) {
    throw new MemoryRemovalError(404, 'MEMORY_NOT_FOUND');
  }
  // An observation is derived, not curated: Hindsight answers 4xx and nothing changes.
  if (response.status >= 400 && response.status < 500) {
    throw new MemoryRemovalError(409, 'MEMORY_NOT_REMOVABLE');
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory answered ${response.status}`);
  }
  logger.info(
    `[memory-browser] memory ${id} of the ${archive} archive ${action}d by ${user.id} at ${at}`,
  );
  return { id, archive, state, at };
}

module.exports = {
  MemoryRemovalError,
  removeMemory: (args) => changeMemoryState('remove', args),
  restoreMemory: (args) => changeMemoryState('restore', args),
};
