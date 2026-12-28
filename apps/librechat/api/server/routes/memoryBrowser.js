const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  MEMORY_TYPES,
  ARCHIVES,
  MAX_FILTER_TAGS,
  MAX_TAG_CHARS,
  MAX_SEARCH_CHARS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_OFFSET,
  isMemoryBrowserConfigured,
  listMemoryItems,
  listMemoryTags,
} = require('~/server/services/memoryBrowser');
const {
  MemoryRemovalError,
  removeMemory,
  restoreMemory,
} = require('~/server/services/memoryRemoval');
const { isCleanupConfigured, cleanupRequest } = require('~/server/services/memoryCleanup');
const {
  MemoryQuestionsError,
  isQuestionsConfigured,
  listQuestions,
  answerQuestion,
  undoSettlement,
  readPause,
  setPause,
} = require('~/server/services/memoryQuestions');
const {
  MIN_SEARCH_CHARS,
  SAFE_ID,
  MemoryMapNotFoundError,
  isMemoryMapConfigured,
  memoryDetail,
  searchMap,
} = require('~/server/services/memoryMap');
const {
  MemoryLayoutError,
  readLayout,
  readLinks,
  readPoint,
  readSnippets,
  locatePoints,
} = require('~/server/services/memoryLayout');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const { isPerson } = require('~/server/services/guestRole');

/**
 * Product patch: the read-only memory view's data (docs/develop/head/memory.md, "The memory page").
 *
 * Nothing but `GET` is registered here, with `POST /cleanup` (it starts a cleanup run), `POST /items/:id/remove` and `POST /items/:id/restore` (the memory
 * gate's invalidation of one memory, `memoryRemoval.js`) and the pause's, so any other verb falls through to the app's 404. The bank
 * is not a parameter: the query is an allowlist, and a `bank` or `bank_id` is refused like any
 * other name it does not know. The bank and the key come from the environment the deployment
 * renders (`TENANT_MEMORY_URL`, `TENANT_MEMORY_API_KEY`).
 */
const router = express.Router();

const QUERY_NAMES = new Set(['type', 'q', 'offset', 'limit', 'archive', 'tags', 'from', 'to']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day: `2026-02-31` has the right shape and is not one. */
const validDay = (value) => {
  if (value === undefined) {
    return true;
  }
  const at = DAY.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
};
const TAG_SHAPE = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

/**
 * `a,b` as a list of safe tags, or `null` when one is not allowed. Empty is no filter. A `by:<key>` tag names who wrote a group memory, which
 * only an administrator is shown: filtering by it would tell anyone else who wrote what, so it is not a filter.
 */
function parseTags(value) {
  if (value === undefined || value === '') {
    return [];
  }
  const tags = [...new Set(value.split(','))];
  return tags.length <= MAX_FILTER_TAGS &&
    tags.every(
      (tag) => tag.length <= MAX_TAG_CHARS && TAG_SHAPE.test(tag) && !tag.startsWith('by:'),
    )
    ? tags
    : null;
}

/** The query as validated values, or `null` when anything in it is not allowed. */
function parseQuery(query) {
  const names = Object.keys(query);
  if (
    names.some((name) => !QUERY_NAMES.has(name)) ||
    names.some((n) => typeof query[n] !== 'string')
  ) {
    return null;
  }
  const integer = (name, fallback, min, max) => {
    if (query[name] === undefined) {
      return fallback;
    }
    const value = Number(query[name]);
    return /^\d{1,7}$/.test(query[name]) && value >= min && value <= max ? value : NaN;
  };
  const type = query.type === '' ? undefined : query.type;
  const q = query.q?.trim();
  const parsed = {
    type,
    q: q === '' ? undefined : q,
    offset: integer('offset', 0, 0, MAX_OFFSET),
    limit: integer('limit', DEFAULT_LIMIT, 1, MAX_LIMIT),
    archive: query.archive ?? 'mine',
    tags: parseTags(query.tags),
    from: query.from,
    to: query.to,
  };
  if (
    !ARCHIVES.includes(parsed.archive) ||
    parsed.tags === null ||
    !validDay(parsed.from) ||
    !validDay(parsed.to) ||
    (parsed.from !== undefined && parsed.to !== undefined && parsed.from > parsed.to) ||
    (parsed.type !== undefined && !MEMORY_TYPES.includes(parsed.type)) ||
    (parsed.q !== undefined && parsed.q.length > MAX_SEARCH_CHARS) ||
    Number.isNaN(parsed.offset) ||
    Number.isNaN(parsed.limit)
  ) {
    return null;
  }
  return parsed;
}

const memorySection = requireSection('memory');
/**
 * The pages of a person's own archive. Somebody who is only in a team holds no section: their own is theirs to read and to remove
 * from, and the team archive (`archive=group`), which is the installation's, is not there for them.
 */
function ownArchive(req, res, next) {
  if (!isPerson(req.user)) {
    return memorySection(req, res, next);
  }
  return (req.query.archive ?? 'mine') === 'mine'
    ? next()
    : res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
}

router.get('/items', requireJwtAuth, ownArchive, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const parsed = parseQuery(req.query);
  if (parsed == null) {
    return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
  }
  if (!isMemoryBrowserConfigured(parsed.archive)) {
    return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
  }
  try {
    res.json(await listMemoryItems(parsed, req.user));
  } catch (error) {
    logger.error(`[memory-browser] could not list the memory: ${error.message}`);
    res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
  }
});

router.get('/tags', requireJwtAuth, ownArchive, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const names = Object.keys(req.query);
  const archive = req.query.archive ?? 'mine';
  if (names.some((name) => name !== 'archive') || !ARCHIVES.includes(archive)) {
    return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
  }
  if (!isMemoryBrowserConfigured(archive)) {
    return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
  }
  try {
    res.json(await listMemoryTags(archive, req.user));
  } catch (error) {
    logger.error(`[memory-browser] could not list the tags: ${error.message}`);
    res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
  }
});

/**
 * The memory map: the whole layout, the memories at its points, one memory in full, and a search across the themes and memories. Every
 * route is a `GET` on the signed-in person's own bank (`services/memoryMap.js`): no bank, no archive and no key is a parameter, and the query is an
 * allowlist per route.
 */
/** Whether the request carries no query at all. */
const bare = (req) => Object.keys(req.query).length === 0;

function layoutFailed(res, error) {
  if (error instanceof MemoryLayoutError) {
    return res.status(error.status).json({ code: error.code });
  }
  logger.error(`[memory-browser] could not read the map layout: ${error.message}`);
  res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
}

/** One map route: no cache, the map's own configuration, the answer of `read`, and a code (never the memory's words) on failure. */
function mapRoute(parse, read) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = parse(req);
    if (parsed == null) {
      return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
    }
    if (!isMemoryMapConfigured()) {
      return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
    }
    try {
      res.json(await read(parsed, req.user));
    } catch (error) {
      if (error instanceof MemoryMapNotFoundError) {
        return res.status(404).json({ code: 'MEMORY_MAP_NOT_FOUND' });
      }
      logger.error(`[memory-browser] could not read the map: ${error.message}`);
      res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
    }
  };
}

router.get(
  '/map/memories/:id',
  requireJwtAuth,
  requireSection('memory'),
  mapRoute(
    (req) => (bare(req) && SAFE_ID.test(req.params.id) ? { id: req.params.id } : null),
    ({ id }, user) => memoryDetail(id, user),
  ),
);

/** The whole map in one download, revalidated by its version: the browser keeps it and a second visit downloads nothing. */
router.get('/map/layout', requireJwtAuth, requireSection('memory'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (Object.keys(req.query).length > 0) {
    return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
  }
  if (!isMemoryMapConfigured()) {
    return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
  }
  try {
    const { etag, body } = await readLayout(req.user, req.get('if-none-match'));
    res.set({ 'Cache-Control': 'private, no-cache', ETag: etag });
    if (body === undefined) {
      return res.status(304).end();
    }
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'gzip',
      'Content-Length': String(body.length),
    });
    res.end(body);
  } catch (error) {
    layoutFailed(res, error);
  }
});

const VERSION = /^[0-9a-f]{16}$/;
/** `a,b,c` as at most `max` values that match, else null. */
const listOf = (value, pattern, max) => {
  const all = typeof value === 'string' ? value.split(',') : [];
  return all.length > 0 && all.length <= max && all.every((one) => pattern.test(one)) ? all : null;
};
/** The query holds these keys and no other. */
const only = (query, ...keys) => Object.keys(query).every((key) => keys.includes(key));

/** The links of one version of the map, which never change: a browser that holds them asks again and gets nothing back. */
router.get('/map/layout/links', requireJwtAuth, requireSection('memory'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { v } = req.query;
  if (!VERSION.test(v) || !only(req.query, 'v')) {
    return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
  }
  if (!isMemoryMapConfigured()) {
    return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
  }
  try {
    const etag = `"links-${v}"`;
    res.set({ 'Cache-Control': 'private, no-cache', ETag: etag });
    if (req.get('if-none-match') === etag) {
      return res.status(304).end();
    }
    const body = await readLinks(req.user, v);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'gzip',
      'Content-Length': String(body.length),
    });
    res.end(body);
  } catch (error) {
    res.set('Cache-Control', 'no-store');
    res.removeHeader('ETag');
    layoutFailed(res, error);
  }
});

/** One map route that answers JSON about points: the map's configuration, the answer of `read`, and a code on failure. */
function pointRoute(parse, read) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = parse(req);
    if (parsed == null) {
      return res.status(400).json({ code: 'INVALID_MEMORY_QUERY' });
    }
    if (!isMemoryMapConfigured()) {
      return res.status(404).json({ code: 'MEMORY_NOT_CONFIGURED' });
    }
    try {
      res.json(await read(parsed, req.user));
    } catch (error) {
      layoutFailed(res, error);
    }
  };
}

router.get(
  '/map/layout/points/:index',
  requireJwtAuth,
  requireSection('memory'),
  pointRoute(
    ({ params, query }) =>
      /^\d{1,9}$/.test(params.index) && VERSION.test(query.v) && only(query, 'v')
        ? { index: Number(params.index), v: query.v }
        : null,
    ({ index, v }, user) => readPoint(user, v, index),
  ),
);

router.get(
  '/map/layout/snippets',
  requireJwtAuth,
  requireSection('memory'),
  pointRoute(
    ({ query }) => {
      const indices = listOf(query.i, /^\d{1,9}$/, 30);
      return indices && VERSION.test(query.v) && only(query, 'v', 'i')
        ? { v: query.v, indices: indices.map(Number) }
        : null;
    },
    ({ v, indices }, user) => readSnippets(user, v, indices),
  ),
);

router.get(
  '/map/layout/locate',
  requireJwtAuth,
  requireSection('memory'),
  pointRoute(
    ({ query }) => {
      const ids = listOf(query.id, SAFE_ID, 10);
      return ids && only(query, 'id') ? { ids } : null;
    },
    ({ ids }, user) => locatePoints(user, ids),
  ),
);

router.get(
  '/map/search',
  requireJwtAuth,
  requireSection('memory'),
  mapRoute(
    (req) => {
      const names = Object.keys(req.query);
      const q = req.query.q;
      return names.some((name) => name !== 'q') ||
        typeof q !== 'string' ||
        q.trim().length < MIN_SEARCH_CHARS ||
        q.trim().length > MAX_SEARCH_CHARS
        ? null
        : { q: q.trim() };
    },
    ({ q }, user) => searchMap(q, user),
  ),
);

/**
 * Removing a memory: the gate invalidates it, never deletes it, and `restore` puts it back (the undo the page offers for a few seconds).
 * `archive` is `mine` (the default) or `group`, an administrator's.
 */
function removal(action) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const names = Object.keys(req.query);
    const archive = req.query.archive ?? 'mine';
    if (names.some((name) => name !== 'archive') || typeof archive !== 'string') {
      return res.status(400).json({ code: 'INVALID_MEMORY_REMOVAL' });
    }
    try {
      res.json(await action({ id: req.params.id, archive, user: req.user }));
    } catch (error) {
      if (error instanceof MemoryRemovalError) {
        return res.status(error.status).json({ code: error.code });
      }
      logger.error(`[memory-browser] a memory could not be changed: ${error.message}`);
      res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
    }
  };
}

router.post('/items/:id/remove', requireJwtAuth, ownArchive, removal(removeMemory));
router.post('/items/:id/restore', requireJwtAuth, ownArchive, removal(restoreMemory));

/** The cleanup of the person's own bank: the gate's status, and a run on demand. The bank is the session's, never a parameter. */
function cleanup(method) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isCleanupConfigured()) {
      return res.status(404).json({ code: 'MEMORY_CLEANUP_NOT_CONFIGURED' });
    }
    try {
      const { status, body } = await cleanupRequest(method, req.user);
      res.status(status).json(body);
    } catch (error) {
      logger.error(`[memory-browser] memory cleanup ${method} failed: ${error.message}`);
      res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
    }
  };
}

router.get('/cleanup', requireJwtAuth, requireSection('memory'), cleanup('GET'));
router.post('/cleanup', requireJwtAuth, requireSection('memory'), cleanup('POST'));

/**
 * The Maintenance tab's questions (docs/develop/head/memory.md, "The Maintenance tab"): the memories of an archive that cannot both hold, with the
 * answers that say what happens, and what the cleanup settled by itself this week with an undo per item. The memory gate holds them
 * (`services/memoryQuestions.js`); the bank is the session's, the group archive's only for an administrator (403 `MEMORY_QUESTIONS_FORBIDDEN`
 * for anyone else), and who answers is the session's, never a field of the request. A code on failure, never the gate's words.
 */
const QUESTION_ID = /^[a-f0-9]{16}$/;

/** `value` as an integer in `[min, max]`, `fallback` when absent, `null` when it is anything else. */
function wholeNumber(value, fallback, min, max) {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== 'string' ||
    !/^\d{1,6}$/.test(value) ||
    Number(value) < min ||
    Number(value) > max
  ) {
    return null;
  }
  return Number(value);
}

/** One questions route: no cache, 404 when the gate is not configured, the answer of `run`, and a code on failure. */
function questionRoute(parse, run) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = parse(req);
    if (parsed == null) {
      return res.status(400).json({ code: 'INVALID_MEMORY_QUESTION' });
    }
    if (!isQuestionsConfigured()) {
      return res.status(404).json({ code: 'MEMORY_QUESTIONS_NOT_CONFIGURED' });
    }
    try {
      res.json(await run(parsed, req.user));
    } catch (error) {
      if (error instanceof MemoryQuestionsError) {
        return res.status(error.status).json({ code: error.code });
      }
      logger.error(`[memory-browser] memory questions failed: ${error.message}`);
      res.status(502).json({ code: 'MEMORY_UNAVAILABLE' });
    }
  };
}

/** `?archive=` (`mine` by default) and nothing else but `names`; `null` when the query holds anything more. */
function archiveQuery(query, names = []) {
  const allowed = new Set(['archive', ...names]);
  if (Object.keys(query).some((name) => !allowed.has(name))) {
    return null;
  }
  const archive = query.archive ?? 'mine';
  return typeof archive === 'string' && ARCHIVES.includes(archive) ? archive : null;
}

router.get(
  '/questions',
  requireJwtAuth,
  requireSection('memory'),
  questionRoute(
    (req) => {
      const archive = archiveQuery(req.query, ['offset', 'limit']);
      const offset = wholeNumber(req.query.offset, 0, 0, MAX_OFFSET);
      const limit = wholeNumber(req.query.limit, 25, 1, 50);
      return archive == null || offset == null || limit == null ? null : { archive, offset, limit };
    },
    (parsed, user) => listQuestions({ user, ...parsed }),
  ),
);

router.post(
  '/questions/:id/answer',
  requireJwtAuth,
  requireSection('memory'),
  questionRoute(
    (req) => {
      const archive = archiveQuery(req.query);
      const { answer } = req.body ?? {};
      return archive == null ||
        !QUESTION_ID.test(req.params.id) ||
        answer == null ||
        typeof answer !== 'object'
        ? null
        : { archive, id: req.params.id, answer };
    },
    (parsed, user) => answerQuestion({ user, ...parsed }),
  ),
);

router.post(
  '/questions/:id/undo',
  requireJwtAuth,
  requireSection('memory'),
  questionRoute(
    (req) => {
      const archive = archiveQuery(req.query);
      return archive == null || !QUESTION_ID.test(req.params.id)
        ? null
        : { archive, id: req.params.id };
    },
    (parsed, user) => undoSettlement({ user, ...parsed }),
  ),
);

/**
 * The person's own memory switch: off, every voice and tool of theirs is answered "memory is paused" by the gate and reads and writes nothing; on, it
 * goes on as before. No restart, no admin page; the installation's `features.memory` switch is the administrator's and is not this one. The person's
 * own archive only, and the bank is the session's.
 */
router.get(
  '/pause',
  requireJwtAuth,
  requireSection('memory'),
  questionRoute(
    (req) => (Object.keys(req.query).length === 0 ? {} : null),
    (_parsed, user) => readPause(user),
  ),
);

router.put(
  '/pause',
  requireJwtAuth,
  requireSection('memory'),
  questionRoute(
    (req) =>
      Object.keys(req.query).length === 0 && typeof req.body?.paused === 'boolean'
        ? { paused: req.body.paused }
        : null,
    ({ paused }, user) => setPause(user, paused),
  ),
);

module.exports = router;
