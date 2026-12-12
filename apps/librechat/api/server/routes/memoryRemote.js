const { HOP_BY_HOP, pipeToUpstream } = require('~/server/services/relayPipe');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/memory.md ("Memory keys and the remote memory path", LOR-900).
 *
 * The path a person's coding agents (omp, Claude Code, Codex) reach their own memory on, from this machine or another, through the
 * head's own origin. A key (`mk_` and 64 hex, made on the memory page) is the only credential: the memory gate checks it, this file
 * holds no session and no key of its own. It relays `/mcp/<bank>/` and `/v1/default/banks/<bank>[/...]` and nothing else, and only
 * for a request that carries a key, so neither a session nor the head's own gate key can be relayed through it.
 *
 * Mounted before the body parsers (`index.js`): the body is piped as bytes and an answer may be an event stream that must flow
 * event by event.
 */

const KEY_HEADER = /^Bearer mk_[a-f0-9]{64}$/;
const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}';
const MCP_PATH = new RegExp(`^/mcp/${SEGMENT}/?$`);
const BANK_PATH = new RegExp(`^/v1/default/banks/${SEGMENT}(/.*)?$`);

/** Request headers that are not the agent's to send on: the head's own, and whoever stands in front of it. */
const NOT_FORWARDED = new Set(['host', 'cookie', 'x-vera-identity', 'x-memory-tags']);

function requestHeaders(incoming) {
  const headers = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!HOP_BY_HOP.has(name) && !NOT_FORWARDED.has(name) && !name.startsWith('x-forwarded-')) {
      headers[name] = value;
    }
  }
  /** No compression: an event stream must not wait for a block to fill. */
  headers['accept-encoding'] = 'identity';
  return headers;
}

/** The path to relay (`/mcp/<seg>` normalised to a trailing slash) with the query kept, or null when it is not one this path relays. */
function relayTarget(url) {
  const queryAt = url.indexOf('?');
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const query = queryAt === -1 ? '' : url.slice(queryAt);
  if (path.split('/').some((part) => part === '..' || part === '.')) {
    return null;
  }
  if (MCP_PATH.test(path)) {
    return `${path.endsWith('/') ? path : `${path}/`}${query}`;
  }
  return BANK_PATH.test(path) ? `${path}${query}` : null;
}

function remoteMemory(req, res) {
  res.set('Cache-Control', 'no-store');
  const target = relayTarget(req.url);
  if (target == null) {
    return res.status(404).json({ code: 'NOT_FOUND' });
  }
  if (!KEY_HEADER.test(req.headers.authorization ?? '')) {
    return res.status(401).json({ code: 'MEMORY_KEY_REQUIRED' });
  }
  let gate;
  try {
    gate = new URL((process.env.TENANT_MEMORY_GATE_URL ?? '').trim());
  } catch {
    return res.status(404).json({ code: 'MEMORY_KEYS_NOT_CONFIGURED' });
  }
  pipeToUpstream({
    req,
    res,
    origin: gate,
    path: target,
    headers: requestHeaders(req.headers),
    tag: 'memory-remote',
    unavailableCode: 'MEMORY_UNAVAILABLE',
  });
}

module.exports = remoteMemory;
