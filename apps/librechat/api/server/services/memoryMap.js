const { accessFromEnv, bankFor } = require('~/server/services/tenantBank');
const {
  MemoryUnavailableError,
  SAFE_ID,
  escapeLike,
  isRemovable,
  isMemoryBrowserConfigured,
  lookUpSources,
  memoryCard,
  memoryGet,
  memoryTarget,
  text,
} = require('~/server/services/memoryBrowser');

/**
 * Product patch: what the memory map asks of one memory (docs/develop/head/memory.md): the memory in full, and a search across the themes and the
 * memories. The whole map is `memoryLayout.js`.
 *
 * Reads only, and only of the signed-in person's own bank: the bank is never an input. Hindsight is read through `memoryGet`, which sends
 * `GET` and nothing else; the catalogue of themes comes from the memory gate (`TENANT_MEMORY_GATE_URL`, `MEMORY_GATE_KEY`) with the bank filled
 * in from the session. Nothing here writes to either.
 */

const REQUEST_TIMEOUT_MS = 8000;
const DEADLINE_MS = 20000;
const SNIPPET_CHARS = 200;
const MEMBERS_TTL_MS = 60 * 1000;
const CACHED_BANKS = 6;
const SEARCH_THEMES = 5;
const SEARCH_MEMORIES = 8;
const MIN_SEARCH_CHARS = 2;

/** `th-` and ten hex digits, made once by the cleanup. */
const THEME_ID = /^th-[0-9a-f]{10}$/;

class MemoryMapNotFoundError extends Error {
  constructor(what) {
    super(`${what} not found`);
    this.name = 'MemoryMapNotFoundError';
  }
}

const gateOrigin = () => (process.env.TENANT_MEMORY_GATE_URL ?? '').trim().replace(/\/+$/, '');

const isMemoryMapConfigured = () =>
  gateOrigin() !== '' &&
  (process.env.MEMORY_GATE_KEY ?? '').trim() !== '' &&
  isMemoryBrowserConfigured('mine');

/** `GET <gate>/themes/<bank><path>`: the catalogue the cleanup keeps, read only. The bank is the session's. */
async function gateGet(path, user) {
  const url = `${gateOrigin()}/themes/${encodeURIComponent(bankFor(accessFromEnv(), user))}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${(process.env.MEMORY_GATE_KEY ?? '').trim()}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MemoryUnavailableError(`memory gate request failed: ${error.name}`);
  }
  if (!response.ok) {
    throw new MemoryUnavailableError(`memory gate answered ${response.status}`, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new MemoryUnavailableError('memory gate answered with something that is not JSON');
  }
}

/** One value per key, kept for `ttl`; a load in flight is shared and a failed one is not kept. Bounded, oldest out. */
function cacheOf(ttl) {
  const kept = new Map();
  const read = (key, load) => {
    const now = Date.now();
    const found = kept.get(key);
    if (found != null && now - found.at < ttl) {
      return found.value;
    }
    kept.delete(key);
    const value = load();
    kept.set(key, { at: now, value });
    value.catch(() => {
      if (kept.get(key)?.value === value) {
        kept.delete(key);
      }
    });
    while (kept.size > CACHED_BANKS) {
      kept.delete(kept.keys().next().value);
    }
    return value;
  };
  read.clear = () => kept.clear();
  return read;
}

const membersCache = cacheOf(MEMBERS_TTL_MS);

/** A text folded to what a person types: no case, no accents. */
const fold = (value) =>
  value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** The themes of the catalogue the map can name: an id as the cleanup makes them, a name, and memories. */
const themesOf = async (user) => {
  const raw = await gateGet('', user);
  return (Array.isArray(raw?.themes) ? raw.themes : []).flatMap((theme) => {
    const name = text(theme?.name, 80);
    if (!THEME_ID.test(theme?.id ?? '') || !name || !(theme.memories > 0)) {
      return [];
    }
    const aliases = (Array.isArray(theme.aliases) ? theme.aliases : [])
      .map((alias) => text(alias, 60))
      .filter(Boolean);
    return [{ id: theme.id, name, aliases, memories: theme.memories }];
  });
};

/** Which theme each memory is in. */
const membersOf = (user, target) =>
  membersCache(target.url, async () => {
    const members = await gateGet('/members', user);
    return members?.memories && typeof members.memories === 'object' ? members.memories : {};
  });

function pointOf(item, max = SNIPPET_CHARS) {
  const card = memoryCard(item, new Map());
  if (card == null || card.invalidated) {
    return null;
  }
  return { id: card.id, text: text(card.text, max), type: card.type, at: card.at };
}

function targetOf(user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  return target;
}

async function memoryDetail(id, user) {
  const target = targetOf(user);
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  let item;
  try {
    item = await memoryGet(target, `/memories/${encodeURIComponent(id)}`, {}, deadline);
  } catch (error) {
    if (error.status === 404) {
      throw new MemoryMapNotFoundError('memory');
    }
    throw error;
  }
  const [sources, members, themes] = await Promise.all([
    lookUpSources(target, [item], deadline),
    membersOf(user, target),
    themesOf(user),
  ]);
  const card = memoryCard({ ...item, id: item.id ?? id }, sources);
  if (card == null) {
    throw new MemoryMapNotFoundError('memory');
  }
  const { authorKey: _author, ...shown } = card;
  const theme = themes.find((one) => one.id === members[shown.id]);
  return {
    ...shown,
    removable: isRemovable(shown, 'mine', user),
    theme: theme ? { id: theme.id, name: theme.name } : null,
  };
}

/** Themes whose name or alias holds the words, and memories whose text does, each with its theme. */
async function searchMap(q, user) {
  const target = targetOf(user);
  const needle = fold(q);
  const [themes, members, found] = await Promise.all([
    themesOf(user),
    membersOf(user, target),
    memoryGet(
      target,
      '/memories/list',
      { q: escapeLike(q), limit: SEARCH_MEMORIES * 2 },
      AbortSignal.timeout(DEADLINE_MS),
    ).catch(() => null),
  ]);
  const themeById = new Map(themes.map(({ id, name }) => [id, { id, name }]));
  return {
    themes: themes
      .filter((theme) => [theme.name, ...theme.aliases].some((name) => fold(name).includes(needle)))
      .sort((a, b) => b.memories - a.memories)
      .slice(0, SEARCH_THEMES)
      .map(({ id, name, memories }) => ({ id, name, memories })),
    memories: (Array.isArray(found?.items) ? found.items : [])
      .map((item) => {
        const point = pointOf(item);
        return point && { ...point, theme: themeById.get(members[point.id]) ?? null };
      })
      .filter(Boolean)
      .slice(0, SEARCH_MEMORIES),
  };
}

module.exports = {
  MIN_SEARCH_CHARS,
  SAFE_ID,
  MemoryMapNotFoundError,
  isMemoryMapConfigured,
  memoryDetail,
  searchMap,
  clearMapCaches: () => membersCache.clear(),
};
