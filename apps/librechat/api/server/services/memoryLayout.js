const { accessFromEnv, bankFor } = require('~/server/services/tenantBank');
const {
  MemoryUnavailableError,
  SAFE_ID,
  memoryCard,
  memoryGet,
  memoryTarget,
  text,
} = require('~/server/services/memoryBrowser');

/**
 * Product patch: the whole memory map in one download (docs/develop/head/memory.md). The memory gate serves the layout the map service keeps; this
 * passes the bytes on and turns a point of them into its memory and neighbours. Only of the signed-in person's own bank: the bank is never an
 * input. Reads only.
 */

const REQUEST_TIMEOUT_MS = 8000;
const SNIPPET_CHARS = 200;

class MemoryLayoutError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** `GET <gate>/map/<bank><path>` with the head's key. */
async function gate(path, user, headers = {}) {
  const origin = (process.env.TENANT_MEMORY_GATE_URL ?? '').trim().replace(/\/+$/, '');
  const url = `${origin}/map/${encodeURIComponent(bankFor(accessFromEnv(), user))}${path}`;
  try {
    return await fetch(url, {
      headers: {
        ...headers,
        Authorization: `Bearer ${(process.env.MEMORY_GATE_KEY ?? '').trim()}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryUnavailableError(`memory gate request failed: ${error.name}`);
  }
}

/**
 * The person's layout download: `{ etag, body }`, the gzipped bytes of `payload.mjs`, or `{ etag }` when `ifNoneMatch` is still current.
 */
async function readLayout(user, ifNoneMatch) {
  const response = await gate('', user, ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {});
  if (response.status === 404) {
    throw new MemoryLayoutError(404, 'MEMORY_MAP_NOT_READY');
  }
  if (response.status === 304) {
    return { etag: response.headers.get('etag') };
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory gate answered ${response.status}`, response.status);
  }
  return { etag: response.headers.get('etag'), body: Buffer.from(await response.arrayBuffer()) };
}

/** The gzipped links of the download `version` (`payload.mjs`), passed on as they are. */
async function readLinks(user, version) {
  const response = await gate(`/links?v=${encodeURIComponent(version)}`, user);
  if (response.status === 409) {
    throw new MemoryLayoutError(409, 'MEMORY_MAP_STALE');
  }
  if (response.status === 404) {
    throw new MemoryLayoutError(404, 'MEMORY_MAP_NOT_FOUND');
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory gate answered ${response.status}`, response.status);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** One memory as the map lists it, or null when it is gone. */
async function snippet(target, id, signal) {
  if (!SAFE_ID.test(id)) {
    return null;
  }
  let item;
  try {
    item = await memoryGet(target, `/memories/${encodeURIComponent(id)}`, {}, signal);
  } catch (error) {
    if (error.status === 404) {
      return null;
    }
    throw error;
  }
  const card = memoryCard({ ...item, id: item.id ?? id }, new Map());
  if (card == null || card.invalidated) {
    return null;
  }
  return { id: card.id, text: text(card.text, SNIPPET_CHARS), type: card.type, at: card.at };
}

/** A JSON answer of the gate's map routes. */
async function ask(path, user) {
  const response = await gate(path, user);
  if (response.status === 409) {
    throw new MemoryLayoutError(409, 'MEMORY_MAP_STALE');
  }
  if (response.status === 404) {
    throw new MemoryLayoutError(404, 'MEMORY_MAP_NOT_FOUND');
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory gate answered ${response.status}`, response.status);
  }
  return response.json();
}

/**
 * The memory at `index` of the download `version` and the memories closest to it: `{ memory, neighbours }`, each neighbour with its own
 * index so that it can be opened in turn. A memory removed since the layout was made is left out.
 */
async function readPoint(user, version, index) {
  const point = await ask(`/points/${index}?v=${encodeURIComponent(version)}`, user);
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const [memory, ...near] = await Promise.all(
    [{ index, id: point.id }, ...point.neighbours].map(async (one) => {
      const found = await snippet(target, one.id, signal);
      return found && { ...found, index: one.index };
    }),
  );
  if (memory == null) {
    throw new MemoryLayoutError(404, 'MEMORY_MAP_NOT_FOUND');
  }
  return { memory, neighbours: near.filter(Boolean) };
}

/** The first words of the memories at `indices` of the download `version`, for the labels of the closest zoom. */
async function readSnippets(user, version, indices) {
  const found = await ask(`/points?v=${encodeURIComponent(version)}&i=${indices.join(',')}`, user);
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const points = await Promise.all(
    found.points.map(async (one) => {
      const item = await snippet(target, one.id, signal);
      return item && { ...item, index: one.index };
    }),
  );
  return { points: points.filter(Boolean) };
}

/** Where the memories of `ids` are on the map: `{ version, points: [{ id, index }] }`; one the layout does not hold is left out. */
async function locatePoints(user, ids) {
  return ask(`/locate?id=${ids.map(encodeURIComponent).join(',')}`, user);
}

module.exports = {
  MemoryLayoutError,
  readLayout,
  readLinks,
  readPoint,
  readSnippets,
  locatePoints,
};
