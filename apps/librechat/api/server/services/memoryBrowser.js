const { logger } = require('@librechat/data-schemas');
const { BANK_PLACEHOLDER, fillBank } = require('~/server/services/tenantBank');
const { accessOf, isOwner } = require('~/server/services/tenantAccess');
const { getUserById } = require('~/models');

/**
 * Product patch: the read-only memory view's data (docs/fork.md, "The memory view").
 *
 * The bank is not an input. `TENANT_MEMORY_URL` is the Hindsight bank's own URL
 * (`.../v1/default/banks/<bank>`, rendered from the tenant file) and `TENANT_MEMORY_API_KEY` the key
 * for it; neither leaves this process. The only way out of this file is `get`, which sends `GET` and
 * nothing else, so there is no write verb here to call. A removal is `memoryRemoval.js`'s, which asks for
 * the same target through `memoryTarget`.
 */

const MEMORY_TYPES = ['world', 'experience', 'observation'];
/** `mine` is the signed-in person's own bank; `group` the tenant's shared one (`TENANT_GROUP_MEMORY_URL`, a fixed bank). */
const ARCHIVES = ['mine', 'group'];
const MAX_FILTER_TAGS = 8;
const MAX_TAG_CHARS = 60;
/** Hindsight trims a tags page to 1000; the page asks again until the bank's own total is read, so no tag is dropped silently. */
const TAG_PAGE = 1000;
const MAX_TAG_PAGES = 100;
/** The tag the group server's mount writes: who added a group memory, as the head's user key. */
const AUTHOR_TAG_PREFIX = 'by:';
const USER_KEY_HEX = /^[0-9a-f]{24}$/;
const MAX_SEARCH_CHARS = 100;
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 50;
const MAX_OFFSET = 100000;
const REQUEST_TIMEOUT_MS = 8000;
/** One page is five reads and the source lookups; together they get this long, not a minute. */
const PAGE_DEADLINE_MS = 15000;
/** Source memories do not change once retained, so what a lookup found is kept (bounded, oldest out). */
const SOURCE_CACHE_MAX = 500;
const sourceCache = new Map();
/** Source lookups for the observations of one page: bounded in count and in parallelism. */
const SOURCE_LOOKUP_CAP = 60;
const SOURCE_LOOKUP_PARALLEL = 8;
const MAX_TAGS = 12;
const REDACTION_MARK = /\[REDACTED:[^\]]*\]/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

class MemoryUnavailableError extends Error {
  /** `status` is the memory's own HTTP status when it answered one (a 404 is a memory that is not there, not a memory that is down). */
  constructor(message, status) {
    super(message);
    this.name = 'MemoryUnavailableError';
    this.status = status;
  }
}

/** The team archive is shared: only the tenant's administrators (the owner, or a member of an admin role) read who wrote in it and may take a memory out of it. */
const isArchiveAdmin = (user) => isOwner(user) || accessOf(user).kind === 'admin';

/** Whether `user` may remove a memory from `archive`: their own archive always, the team's only as an administrator. */
const mayRemoveFrom = (archive, user) => archive === 'mine' || isArchiveAdmin(user);

/** A curated kind only (an observation is derived), still valid, in an archive this person may remove from: the page draws Rimuovi for these. */
const isRemovable = (card, archive, user) =>
  mayRemoveFrom(archive, user) &&
  !card.invalidated &&
  (card.type === 'world' || card.type === 'experience');

/** The bank's URL and key, or `null` when this deployment has no memory to show. */
function memoryTarget(user, archive = 'mine') {
  const configured = (
    archive === 'group'
      ? (process.env.TENANT_GROUP_MEMORY_URL ?? '')
      : (process.env.TENANT_MEMORY_URL ?? '')
  ).trim();
  // TENANT-ONLY (LOR-638): `{{ASSISTANT_USER_BANK}}` is the signed-in person's own bank. An unsafe user id throws:
  // the page is refused rather than showing another person's memory.
  const url = (
    configured.includes(BANK_PLACEHOLDER) ? fillBank(configured, user) : configured
  ).replace(/\/+$/, '');
  const key = (process.env.TENANT_MEMORY_API_KEY ?? '').trim();
  return url && key ? { url, key } : null;
}

const isMemoryBrowserConfigured = (archive = 'mine') =>
  (
    process.env[archive === 'group' ? 'TENANT_GROUP_MEMORY_URL' : 'TENANT_MEMORY_URL'] ?? ''
  ).trim() !== '' && (process.env.TENANT_MEMORY_API_KEY ?? '').trim() !== '';

/** The bank's name as the URL ends, for display only. */
function bankName(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

/** `GET <bank url><path>?<params>` and the parsed JSON. The one request this module can make. */
async function get(target, path, params = {}, deadline) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      // Hindsight reads a repeated name as a list (`tags=a&tags=b`).
      value.forEach((one) => query.append(name, String(one)));
    } else if (value !== undefined && value !== null && value !== '') {
      query.set(name, String(value));
    }
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  let response;
  try {
    response = await fetch(`${target.url}${path}${suffix}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${target.key}`, Accept: 'application/json' },
      redirect: 'error',
      signal: deadline
        ? AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), deadline])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryUnavailableError(`memory request failed: ${error.name}`);
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory answered ${response.status}`, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new MemoryUnavailableError('memory answered with something that is not JSON');
  }
}

/** A search as a literal substring: Hindsight matches with LIKE, where `%`, `_` and `\` mean more. */
const escapeLike = (value) => value.replace(/[\\%_]/g, '\\$&');

/** A bounded string, never cut between the halves of a surrogate pair. */
function text(value, max) {
  if (typeof value !== 'string') {
    return null;
  }
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return cut.length === max && last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
const when = (value) => {
  const stamp = typeof value === 'string' ? value : null;
  return stamp != null && Number.isFinite(Date.parse(stamp)) ? stamp : null;
};

/** A text reduced to what a person reads: case and runs of white space do not make two memories different. */
const sameTextKey = (value) =>
  typeof value === 'string'
    ? value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
    : null;

/**
 * An observation whose text is one of the facts it was consolidated from says nothing the fact does not: the page would show the
 * same sentence twice back to back (LOR-729). Only a source that could be read can prove it; an unread one never hides a card.
 */
function restatesItsSource(item, sources) {
  if (item?.fact_type !== 'observation' && item?.type !== 'observation') {
    return false;
  }
  const mine = sameTextKey(item.text);
  if (!mine || !Array.isArray(item.source_memory_ids)) {
    return false;
  }
  return item.source_memory_ids.some((id) => sources.get(id)?.sameText === mine);
}

/** The memory a derived item points at, reduced to the document it was retained from. */
async function lookUpSources(target, items, deadline) {
  const wanted = new Set();
  for (const item of items) {
    if (item.document_id || !Array.isArray(item.source_memory_ids)) {
      continue;
    }
    for (const id of item.source_memory_ids) {
      if (
        typeof id === 'string' &&
        id !== 'list' &&
        SAFE_ID.test(id) &&
        wanted.size < SOURCE_LOOKUP_CAP
      ) {
        wanted.add(id);
      }
    }
  }
  const found = new Map();
  for (const id of [...wanted]) {
    // Keyed by bank too: with a bank per person (LOR-638) one person's source is never another's cache hit.
    if (sourceCache.has(`${target.url}|${id}`)) {
      found.set(id, sourceCache.get(`${target.url}|${id}`));
      wanted.delete(id);
    }
  }
  const queue = [...wanted];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const source = await get(target, `/memories/${encodeURIComponent(id)}`, {}, deadline);
        const read = {
          documentId: text(source.document_id, 100),
          retainedAt: when(source.mentioned_at),
          sameText: sameTextKey(source.text),
        };
        found.set(id, read);
        if (sourceCache.size >= SOURCE_CACHE_MAX) {
          sourceCache.delete(sourceCache.keys().next().value);
        }
        sourceCache.set(`${target.url}|${id}`, read);
      } catch (error) {
        logger.warn(`[memory-browser] a source memory could not be read: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SOURCE_LOOKUP_PARALLEL, queue.length) }, worker));
  return found;
}

/**
 * Where an item came from, in the only terms Hindsight records: a fact carries the document it was
 * retained from, an observation carries the memories it was consolidated from, and neither carries
 * a conversation. An item with neither is `none`: nothing is invented.
 */
function provenanceOf(item, sources, retainedAt) {
  const documentId = text(item.document_id, 100);
  if (documentId) {
    return { kind: 'document', documentId, context: text(item.context, 120), retainedAt };
  }
  const ids = Array.isArray(item.source_memory_ids)
    ? item.source_memory_ids.filter((id) => typeof id === 'string')
    : [];
  if (ids.length === 0) {
    return { kind: 'none' };
  }
  const documents = new Map();
  for (const id of ids) {
    const source = sources.get(id);
    if (source?.documentId && !documents.has(source.documentId)) {
      documents.set(source.documentId, source.retainedAt);
    }
  }
  return {
    kind: 'derived',
    sourceCount: ids.length,
    documentCount: documents.size,
    documents: [...documents].slice(0, 3).map(([id, at]) => ({ documentId: id, retainedAt: at })),
    retainedAt,
  };
}

/** The head user key a group memory was written under (`by:<key>`), or null. */
function authorKeyOf(tags) {
  const tag = tags.find((one) => one.startsWith(AUTHOR_TAG_PREFIX));
  const key = tag?.slice(AUTHOR_TAG_PREFIX.length);
  return key && USER_KEY_HEX.test(key) ? key : null;
}

/** Names for the author keys of a page, by the head's own user lookup; a key it cannot resolve has no name. */
async function authorNames(keys) {
  const names = new Map();
  await Promise.all(
    [...keys].map(async (key) => {
      try {
        const found = await getUserById(key, 'name username');
        const name = text(found?.name || found?.username, 80);
        if (name) {
          names.set(key, name);
        }
      } catch (error) {
        logger.warn(`[memory-browser] an author could not be looked up: ${error.message}`);
      }
    }),
  );
  return names;
}

function toCard(item, sources) {
  const body = text(item?.text, 6000);
  const id = text(item?.id, 100);
  if (!body || !id) {
    return null;
  }
  const retainedAt = when(item.mentioned_at);
  const type = item.fact_type ?? item.type;
  const allTags = [
    ...new Set(
      (Array.isArray(item.tags) ? item.tags : [])
        .map((tag) => text(tag, MAX_TAG_CHARS))
        .filter((tag) => tag != null && tag !== ''),
    ),
  ];
  return {
    authorKey: authorKeyOf(allTags),
    id,
    text: body,
    type: MEMORY_TYPES.includes(type) ? type : null,
    /** The author tag is a user key, not something to read: it is shown as a name, to an admin, or not at all. */
    tags: allTags.filter((tag) => !tag.startsWith(AUTHOR_TAG_PREFIX)).slice(0, MAX_TAGS),
    invalidated: item.state === 'invalidated',
    edited: when(item.edited_at) != null,
    redacted: REDACTION_MARK.test(body),
    /** The day the memory is about: the axis Hindsight orders the list by and the one a time window cuts. */
    at: when(item.mentioned_at) ?? when(item.date),
    provenance: provenanceOf(item, sources, retainedAt),
  };
}

/** The tags a bank carries with their counts, for the filter chips; the author tags are keys, not chips. */
async function listMemoryTags(archive = 'mine', user) {
  const target = memoryTarget(user, archive);
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const rows = [];
  for (let at = 0; at < MAX_TAG_PAGES; at += 1) {
    const page = await get(target, '/tags', { limit: TAG_PAGE, offset: at * TAG_PAGE });
    if (!Array.isArray(page?.items)) {
      throw new MemoryUnavailableError('memory answered with an unexpected shape');
    }
    rows.push(...page.items);
    if (
      page.items.length < TAG_PAGE ||
      (Number.isInteger(page.total) && rows.length >= page.total)
    ) {
      break;
    }
  }
  const tags = rows
    .map((item) => ({ tag: text(item?.tag, MAX_TAG_CHARS), count: item?.count }))
    .filter(
      (item) => item.tag && !item.tag.startsWith(AUTHOR_TAG_PREFIX) && Number.isInteger(item.count),
    );
  return { tags };
}

/**
 * One page of the bank, newest first as Hindsight lists it, with the totals the filter chips show
 * under the same search and whether the bank is still retaining.
 * @param {{ type?: string, q?: string, offset?: number, limit?: number, archive?: 'mine'|'group', tags?: string[], from?: string, to?: string }} query already validated
 *   (`tags` match any: a memory with at least one of them; `from` and `to` are `YYYY-MM-DD` days, both included, UTC, a window on the day a memory is about)
 * @param {object} [user] the signed-in session (`req.user`): its bank when the URL names `{{ASSISTANT_USER_BANK}}`
 */
async function listMemoryItems(
  { type, q, offset = 0, limit = DEFAULT_LIMIT, archive = 'mine', tags = [], from, to } = {},
  user,
) {
  const target = memoryTarget(user, archive);
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const search = q ? escapeLike(q) : undefined;
  const deadline = AbortSignal.timeout(PAGE_DEADLINE_MS);
  const tagFilter = tags.length > 0 ? { tags, tags_match: 'any' } : {};
  const window =
    from || to
      ? {
          time_field: 'mentioned_at',
          start_date: from ? `${from}T00:00:00Z` : undefined,
          end_date: to ? `${to}T23:59:59.999Z` : undefined,
        }
      : {};
  const count = (kind) =>
    get(
      target,
      '/memories/list',
      { limit: 0, type: kind, q: search, ...tagFilter, ...window },
      deadline,
    ).then((page) => page.total);
  const [page, all, world, experience, observation, stats] = await Promise.all([
    get(
      target,
      '/memories/list',
      { limit, offset, type, q: search, ...tagFilter, ...window },
      deadline,
    ),
    count(undefined),
    count('world'),
    count('experience'),
    count('observation'),
    get(target, '/stats', {}, deadline).catch((error) => {
      logger.warn(`[memory-browser] bank stats unavailable: ${error.message}`);
      return null;
    }),
  ]);
  if (!Array.isArray(page?.items)) {
    throw new MemoryUnavailableError('memory answered with an unexpected shape');
  }
  const sources = await lookUpSources(target, page.items, deadline);
  const cards = page.items
    .filter((item) => !restatesItsSource(item, sources))
    .map((item) => toCard(item, sources))
    .filter(Boolean);
  /**
   * Who added a group memory is the tenant's administrators' to see (the owner and the members of an admin role, as `canUseLearnedSkills`
   * reads it), not LibreChat's own ADMIN role; for anyone else the key is dropped here, never sent.
   */
  const showAuthors = archive === 'group' && isArchiveAdmin(user);
  const names = showAuthors
    ? await authorNames(new Set(cards.map((card) => card.authorKey).filter(Boolean)))
    : new Map();
  const items = cards.map(({ authorKey, ...card }) => {
    const removable = isRemovable(card, archive, user);
    return showAuthors && names.has(authorKey)
      ? { ...card, removable, addedBy: names.get(authorKey) }
      : { ...card, removable };
  });
  const total = Number.isInteger(page.total) ? page.total : items.length;
  const counts = { all, world, experience, observation };
  return {
    bank: bankName(target.url),
    items,
    counts,
    nextOffset: offset + page.items.length < total ? offset + page.items.length : null,
    retaining: Number.isInteger(stats?.pending_operations) ? stats.pending_operations : 0,
  };
}

/** The tag that marks a client voice's memory: what such a bank holds is not the person's own to see on a screen another voice also shows. */
const CLIENT_TAG_PREFIX = 'client:';
/** What the quick prompts' digest may read of a bank, and how far into it. */
const DIGEST_FETCH = 60;
const DIGEST_ITEM_CHARS = 200;

/**
 * The newest items of the signed-in person's own bank, for the quick prompts' digest (LOR-762): at most `limit` of the types the
 * memory page lists, read with one `GET` of the same bank the page reads. An item tagged `client:<x>`, an invalidated one and one
 * carrying a `[REDACTED:...]` mark are skipped, never shortened or masked. An unreachable or unconfigured memory reads as an empty
 * list: the digest is then built from the other sources.
 * @param {object} user the person: the bank is the one `user` names (`{{ASSISTANT_USER_BANK}}`)
 * @param {{ limit?: number }} [options]
 * @returns {Promise<Array<{ id: string, text: string }>>}
 */
async function listMemoryForDigest(user, { limit = 20 } = {}) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    return [];
  }
  const page = await get(target, '/memories/list', { limit: DIGEST_FETCH, offset: 0 });
  if (!Array.isArray(page?.items)) {
    throw new MemoryUnavailableError('memory answered with an unexpected shape');
  }
  const out = [];
  for (const item of page.items) {
    const body = text(item?.text, 6000);
    const id = text(item?.id, 100);
    const type = item?.fact_type ?? item?.type;
    const tags = Array.isArray(item?.tags)
      ? item.tags.filter((tag) => typeof tag === 'string')
      : [];
    if (
      !body ||
      !id ||
      !MEMORY_TYPES.includes(type) ||
      item.state === 'invalidated' ||
      REDACTION_MARK.test(body) ||
      tags.some((tag) => tag.trim().toLowerCase().startsWith(CLIENT_TAG_PREFIX))
    ) {
      continue;
    }
    out.push({ id, text: text(body.replace(/\s+/g, ' ').trim(), DIGEST_ITEM_CHARS) });
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

/** One person's count in `countMemories` gets this long, whatever the shared request timeout. */
const COUNT_TIMEOUT_MS = 3000;

/**
 * How many memories are in `user`'s own bank, for the People list: one `limit=0` read of the list, whose `total` is the whole answer,
 * so no memory's content is ever fetched. `user` is `{ id, email }` (what `machines.userRecord` produces). `null` on any failure
 * (memory not configured, an unsafe user id, the bank unreachable, an answer without a number): the caller says "unknown", never 0.
 * @param {{ id: string, email?: string }} user
 * @param {AbortSignal} [signal]  an outer deadline, on top of the short per-read timeout
 * @returns {Promise<number | null>}
 */
async function countMemories(user, signal) {
  try {
    const target = memoryTarget(user, 'mine');
    if (target == null) {
      return null;
    }
    const deadline = signal
      ? AbortSignal.any([AbortSignal.timeout(COUNT_TIMEOUT_MS), signal])
      : AbortSignal.timeout(COUNT_TIMEOUT_MS);
    const page = await get(target, '/memories/list', { limit: 0 }, deadline);
    return Number.isSafeInteger(page?.total) && page.total >= 0 ? page.total : null;
  } catch {
    return null;
  }
}

module.exports = {
  MEMORY_TYPES,
  ARCHIVES,
  MAX_FILTER_TAGS,
  MAX_TAG_CHARS,
  MAX_SEARCH_CHARS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_OFFSET,
  MemoryUnavailableError,
  memoryTarget,
  mayRemoveFrom,
  isRemovable,
  memoryGet: get,
  memoryCard: toCard,
  lookUpSources,
  escapeLike,
  text,
  when,
  SAFE_ID,
  clearSourceCache: () => sourceCache.clear(),
  isMemoryBrowserConfigured,
  listMemoryItems,
  listMemoryForDigest,
  listMemoryTags,
  countMemories,
};
