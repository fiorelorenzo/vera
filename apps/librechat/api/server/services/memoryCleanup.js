const { BANK_PLACEHOLDER, fillBank } = require('~/server/services/tenantBank');

/**
 * Product patch: the memory cleanup of the signed-in person's own bank (LOR-873). Kept apart from `memoryBrowser.js`, whose one
 * request is a read. `GET` reads the last run and the schedule from the memory gate, `POST` starts a run. The gate's URL is
 * `TENANT_MEMORY_CLEANUP_URL` with the person's bank filled in from the session, never from the request, and `MEMORY_GATE_KEY` the key.
 */

const REQUEST_TIMEOUT_MS = 8000;
/** The statuses that carry a cleanup status body: read (200), started (202) and one already running (409). */
const PASSED_THROUGH = [200, 202, 409];

class MemoryCleanupUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MemoryCleanupUnavailableError';
  }
}

const isCleanupConfigured = () =>
  (process.env.TENANT_MEMORY_CLEANUP_URL ?? '').trim() !== '' &&
  (process.env.MEMORY_GATE_KEY ?? '').trim() !== '';

/**
 * @param {'GET'|'POST'} method
 * @param {object} user the signed-in session (`req.user`)
 * @returns {Promise<{ status: number, body: object }>}
 */
async function cleanupRequest(method, user) {
  const configured = (process.env.TENANT_MEMORY_CLEANUP_URL ?? '').trim();
  const key = (process.env.MEMORY_GATE_KEY ?? '').trim();
  if (!configured || !key) {
    throw new MemoryCleanupUnavailableError('no memory cleanup is configured');
  }
  const url = configured.includes(BANK_PLACEHOLDER) ? fillBank(configured, user) : configured;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryCleanupUnavailableError(`memory cleanup request failed: ${error.name}`);
  }
  if (!PASSED_THROUGH.includes(response.status)) {
    throw new MemoryCleanupUnavailableError(`memory cleanup answered ${response.status}`);
  }
  try {
    return { status: response.status, body: await response.json() };
  } catch {
    throw new MemoryCleanupUnavailableError(
      'memory cleanup answered with something that is not JSON',
    );
  }
}

module.exports = { MemoryCleanupUnavailableError, isCleanupConfigured, cleanupRequest };
