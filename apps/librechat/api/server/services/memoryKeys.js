const { accessFromEnv, bankFor } = require('~/server/services/tenantBank');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/memory.md ("Memory keys and the remote memory path", LOR-900).
 *
 * The signed-in person's memory keys, held and checked by the memory gate (`src/services/memory-gate/gate.mjs`); the head only manages them on
 * the person's behalf. The gate is `TENANT_MEMORY_GATE_URL` (an origin) and `MEMORY_GATE_KEY` the head's bearer. The bank is the session's
 * (`bankFor`), never a parameter of the request.
 */

const REQUEST_TIMEOUT_MS = 8000;
/** The path every key route is mounted on, which the person's agents use as their base URL. */
const REMOTE_PATH = '/api/memory/remote';

class MemoryKeysUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MemoryKeysUnavailableError';
  }
}

const gateOrigin = () => (process.env.TENANT_MEMORY_GATE_URL ?? '').trim().replace(/\/+$/, '');

const isKeysConfigured = () =>
  gateOrigin() !== '' && (process.env.MEMORY_GATE_KEY ?? '').trim() !== '';

/**
 * @param {'GET'|'POST'|'DELETE'} method
 * @param {object} user the signed-in session (`req.user`)
 * @param {{ id?: string, body?: object }} [options]
 * @returns {Promise<{ status: number, bank: string, body: object | null }>}
 */
async function keysRequest(method, user, { id, body } = {}) {
  if (!isKeysConfigured()) {
    throw new MemoryKeysUnavailableError('no memory gate is configured');
  }
  const bank = bankFor(accessFromEnv(), user);
  const url = `${gateOrigin()}/keys/${encodeURIComponent(bank)}${id ? `/${encodeURIComponent(id)}` : ''}`;
  const headers = {
    Authorization: `Bearer ${(process.env.MEMORY_GATE_KEY ?? '').trim()}`,
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryKeysUnavailableError(`memory keys request failed: ${error.name}`);
  }
  if (response.status === 204) {
    return { status: 204, bank, body: null };
  }
  if (![200, 201, 400, 404, 409].includes(response.status)) {
    throw new MemoryKeysUnavailableError(`memory gate answered ${response.status}`);
  }
  try {
    return { status: response.status, bank, body: await response.json() };
  } catch {
    throw new MemoryKeysUnavailableError('memory gate answered with something that is not JSON');
  }
}

module.exports = { MemoryKeysUnavailableError, REMOTE_PATH, isKeysConfigured, keysRequest };
