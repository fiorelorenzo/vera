const { logger } = require('@librechat/data-schemas');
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
  when,
} = require('~/server/services/memoryBrowser');

/**
 * Product patch: the data of the memory map (docs/head/memory.md). Three levels of one archive: the themes the memory
 * gate keeps (islands), the entities of a theme with their co-occurrence links, and the memories around an entity.
 *
 * Reads only, and only of the signed-in person's own bank: the bank is never an input. Hindsight is read through `memoryGet`, which sends
 * `GET` and nothing else; the catalogue of themes comes from the memory gate (`TENANT_MEMORY_GATE_URL`, `MEMORY_GATE_KEY`) with the bank filled
 * in from the session, as the cleanup and the keys do. Nothing here writes to either.
 */

const REQUEST_TIMEOUT_MS = 8000;
const DEADLINE_MS = 20000;
/** What a level draws at most: a few hundred nodes, whatever the archive holds. */
const MAX_NODES = 240;
const MAX_EDGES = 600;
const MAX_MEMORIES = 200;
const MAX_RELATED = 6;
const RELATED_ENTITIES = 3;
const RELATED_PER_ENTITY = 8;
const SNIPPET_CHARS = 280;
const RELATED_CHARS = 200;
const ENTITY_PAGE = 1000;
const MAX_ENTITY_PAGES = 60;
/** Co-occurrence edges read for the whole bank at once; a pair seen once is noise at this size. */
const GRAPH_EDGES = 20000;
const GRAPH_MIN_COUNT = 2;
const ENTITIES_TTL_MS = 5 * 60 * 1000;
const MEMBERS_TTL_MS = 60 * 1000;
const CACHED_BANKS = 6;
/** An entity named by more memories than the biggest theme holds (the person's own name, the assistant) belongs to every theme, so it belongs to none: the map hides it. */
const HUB_FLOOR = 200;
const HUBS_SHOWN = 4;
const SEARCH_THEMES = 5;
const SEARCH_ENTITIES = 6;
const SEARCH_MEMORIES = 5;
const MIN_SEARCH_CHARS = 2;

/** `th-` and ten hex digits, made once by the cleanup; `none` is the one island of the memories no theme took. */
const THEME_ID = /^th-[0-9a-f]{10}$/;
const NO_THEME = 'none';
/** What the catalogue says an entity is, one shape each on the map; what it has not judged yet is `other`. */
const ENTITY_KINDS = ['person', 'organisation', 'place', 'project', 'other'];
/** The most links between themes a level sends: each theme keeps its strongest few, as the entities do. */
const MAX_THEME_LINKS = 240;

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

const entitiesCache = cacheOf(ENTITIES_TTL_MS);
const graphCache = cacheOf(ENTITIES_TTL_MS);
const membersCache = cacheOf(MEMBERS_TTL_MS);

/** A text folded to what a person types: no case, no accents. */
const fold = (value) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function entityOf(item) {
  const id = text(item?.id, 100);
  const name = text(item?.canonical_name, 120);
  if (!id || !SAFE_ID.test(id) || !name) {
    return null;
  }
  return {
    id,
    name,
    mentions: count(item.mention_count),
    firstSeen: when(item.first_seen),
    lastSeen: when(item.last_seen),
  };
}

/** Every entity of the bank, most named first (how Hindsight lists them), with an index by id and by folded name. Read once, kept for a few minutes. */
function entityIndex(target) {
  return entitiesCache(target.url, async () => {
    const rows = [];
    for (let page = 0; page < MAX_ENTITY_PAGES; page += 1) {
      const answer = await memoryGet(target, '/entities', {
        limit: ENTITY_PAGE,
        offset: rows.length,
      });
      if (!Array.isArray(answer?.items)) {
        throw new MemoryUnavailableError('memory answered with an unexpected shape');
      }
      rows.push(...answer.items.map(entityOf).filter(Boolean));
      if (
        answer.items.length === 0 ||
        (Number.isInteger(answer.total) && rows.length >= answer.total)
      ) {
        break;
      }
    }
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byName = new Map();
    for (const row of rows) {
      const key = fold(row.name);
      if (!byName.has(key)) {
        byName.set(key, row);
      }
    }
    return { rows, byId, byName };
  });
}

/** Co-occurrence of entities across the bank: `[a, b, weight]`, the strongest first. */
function entityGraph(target) {
  return graphCache(target.url, async () => {
    const answer = await memoryGet(target, '/entities/graph', {
      limit: GRAPH_EDGES,
      min_count: GRAPH_MIN_COUNT,
    });
    if (!Array.isArray(answer?.edges)) {
      throw new MemoryUnavailableError('memory answered with an unexpected shape');
    }
    return answer.edges
      .map((edge) => [edge?.data?.source, edge?.data?.target, edge?.data?.weight])
      .filter(
        ([a, b, weight]) => typeof a === 'string' && typeof b === 'string' && a !== b && weight > 0,
      )
      .sort((x, y) => y[2] - x[2]);
  });
}

const catalogueOf = (user) => gateGet('', user);
const membersOf = (user, target) =>
  membersCache(target.url, async () => {
    const members = await gateGet('/members', user);
    return {
      entities: members?.entities && typeof members.entities === 'object' ? members.entities : {},
      kinds: members?.kinds && typeof members.kinds === 'object' ? members.kinds : {},
      memories: members?.memories && typeof members.memories === 'object' ? members.memories : {},
    };
  });

/** What the catalogue says an entity (by its name as Hindsight spells it) is: one of the five kinds, `other` when it has not judged it. */
const kindOf = (members, name) => {
  const kind = members.kinds[name];
  return ENTITY_KINDS.includes(kind) ? kind : 'other';
};

function themeOf(theme) {
  if (!THEME_ID.test(theme?.id ?? '')) {
    return null;
  }
  const name = text(theme.name, 80);
  if (!name) {
    return null;
  }
  return {
    id: theme.id,
    name,
    aliases: (Array.isArray(theme.aliases) ? theme.aliases : [])
      .map((alias) => text(alias, 60))
      .filter(Boolean)
      .slice(0, 8),
    entities: count(theme.entities),
    memories: count(theme.memories),
    firstSeen: when(theme.firstSeen),
    lastSeen: when(theme.lastSeen),
    top: (Array.isArray(theme.top) ? theme.top : [])
      .map((entry) => text(entry, 80))
      .filter(Boolean)
      .slice(0, 5),
  };
}

/** The catalogue as the map reads it: the themes with a memory, the links between them (how many entities two share), the redirects of merged ids and the leftover count. */
function readCatalogue(raw) {
  const themes = (Array.isArray(raw?.themes) ? raw.themes : [])
    .map(themeOf)
    .filter((theme) => theme != null && theme.memories > 0);
  const merged = {};
  for (const [from, to] of Object.entries(
    raw?.merged && typeof raw.merged === 'object' ? raw.merged : {},
  )) {
    if (THEME_ID.test(from) && THEME_ID.test(to)) {
      merged[from] = to;
    }
  }
  const known = new Set(themes.map((one) => one.id));
  const links = (Array.isArray(raw?.links) ? raw.links : [])
    .map((link) => ({ a: link?.a, b: link?.b, weight: count(link?.weight) }))
    .filter(
      (link) => link.a !== link.b && known.has(link.a) && known.has(link.b) && link.weight > 0,
    );
  return {
    updatedAt: when(raw?.updatedAt),
    themes,
    links,
    merged,
    unthemed: raw?.unthemed
      ? { memories: count(raw.unthemed.memories), entities: count(raw.unthemed.entities) }
      : null,
  };
}

/** The entities named by more memories than `ceiling`, the most any one theme holds: they sit in every theme at once. `rows` come most named first. */
function hubsOf(rows, ceiling) {
  const hubs = [];
  for (const row of rows) {
    if (row.mentions <= Math.max(ceiling, HUB_FLOOR)) {
      break;
    }
    hubs.push(row);
  }
  return hubs;
}

/** The most memories one island holds, the grey one included. */
const biggestIsland = (catalogue) =>
  Math.max(catalogue.unthemed?.memories ?? 0, ...catalogue.themes.map((theme) => theme.memories));

const totalMemories = (catalogue) =>
  catalogue.themes.reduce((sum, theme) => sum + theme.memories, 0) +
  (catalogue.unthemed?.memories ?? 0);

/**
 * Level one: the islands. The biggest themes (at most `MAX_NODES`) with the memories and entities each holds and the days it covers, and the grey island of what no theme took.
 * Reading it also warms the entity index the lower levels and the search need, so the first click does not wait for it.
 */
async function listThemes(user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const catalogue = readCatalogue(await catalogueOf(user));
  entityIndex(target).catch((error) =>
    logger.warn(`[memory-map] the entities could not be read ahead: ${error.message}`),
  );
  const top = await memoryGet(target, '/entities', { limit: HUBS_SHOWN + 1 }).catch(() => null);
  const hubs = hubsOf(
    (Array.isArray(top?.items) ? top.items : []).map(entityOf).filter(Boolean),
    biggestIsland(catalogue),
  )
    .slice(0, HUBS_SHOWN)
    .map((hub) => hub.name);
  const shown = [...catalogue.themes].sort((a, b) => b.memories - a.memories).slice(0, MAX_NODES);
  const drawn = new Set(shown.map((one) => one.id));
  return {
    updatedAt: catalogue.updatedAt,
    themes: shown,
    links: catalogue.links
      .filter((link) => drawn.has(link.a) && drawn.has(link.b))
      .sort((x, y) => y.weight - x.weight)
      .slice(0, MAX_THEME_LINKS),
    totalThemes: catalogue.themes.length,
    unthemed: catalogue.unthemed,
    memories: totalMemories(catalogue),
    hubs,
  };
}

/** A theme id as the catalogue has it now: a merged id is followed to the theme that took its place. */
function currentThemeId(id, catalogue) {
  return id === NO_THEME ? id : (catalogue.merged[id] ?? id);
}

const overlaps = (row, from, to) =>
  (from == null || row.lastSeen == null || row.lastSeen.slice(0, 10) >= from) &&
  (to == null || row.firstSeen == null || row.firstSeen.slice(0, 10) <= to);

/**
 * Level two: the entities of a theme, the most named first and at most `MAX_NODES`, with the co-occurrence links among them. `from` and `to`
 * (days) keep the entities that were named inside that window: Hindsight dates an entity by its first and last mention, not per day.
 */
async function themeEntities(id, { from, to } = {}, user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const [raw, members, index, graph] = await Promise.all([
    catalogueOf(user),
    membersOf(user, target),
    entityIndex(target),
    entityGraph(target),
  ]);
  const catalogue = readCatalogue(raw);
  const themeId = currentThemeId(id, catalogue);
  const theme =
    themeId === NO_THEME
      ? { id: NO_THEME, name: null, memories: catalogue.unthemed?.memories ?? 0 }
      : catalogue.themes.find((one) => one.id === themeId);
  if (theme == null) {
    throw new MemoryMapNotFoundError('theme');
  }
  const known = new Set(catalogue.themes.map((one) => one.id));
  const hubs = new Set(hubsOf(index.rows, biggestIsland(catalogue)).map((hub) => hub.id));
  const inTheme = index.rows.filter((row) => {
    const assigned = members.entities[row.name];
    return themeId === NO_THEME ? !known.has(assigned) : assigned === themeId;
  });
  const wanted = inTheme.filter((row) => !hubs.has(row.id) && overlaps(row, from, to));
  const nodes = wanted
    .slice(0, MAX_NODES)
    .map((row) => ({ ...row, kind: kindOf(members, row.name) }));
  const shown = new Set(nodes.map((node) => node.id));
  const edges = [];
  for (const [a, b, weight] of graph) {
    if (shown.has(a) && shown.has(b)) {
      edges.push({ a, b, weight });
      if (edges.length >= MAX_EDGES) {
        break;
      }
    }
  }
  return {
    theme: { id: theme.id, name: theme.name, memories: theme.memories },
    total: wanted.length,
    nodes,
    edges,
  };
}

/** A memory as the map draws it: its words (cut), its kind and the day it is about. */
function pointOf(item, max = SNIPPET_CHARS) {
  const card = memoryCard(item, new Map());
  if (card == null || card.invalidated) {
    return null;
  }
  return { id: card.id, text: text(card.text, max), type: card.type, at: card.at };
}

function windowOf({ from, to }) {
  return from || to
    ? {
        time_field: 'mentioned_at',
        start_date: from ? `${from}T00:00:00Z` : undefined,
        end_date: to ? `${to}T23:59:59.999Z` : undefined,
      }
    : {};
}

/** What the catalogue says one entity is. The picture of its memories does not wait on that nor fail with it: the answer is `other` when the entity or the gate cannot be read. */
async function kindOfEntity(entityId, user, target) {
  try {
    const [index, members] = await Promise.all([entityIndex(target), membersOf(user, target)]);
    const row = index.byId.get(entityId);
    return row ? kindOf(members, row.name) : 'other';
  } catch {
    return 'other';
  }
}

/** Level three: the memories that name one entity, newest first as Hindsight lists them, a page of at most `MAX_MEMORIES`. */
async function entityMemories(entityId, { from, to, offset = 0, limit = MAX_MEMORIES } = {}, user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const [page, kind] = await Promise.all([
    memoryGet(
      target,
      '/memories/list',
      { entity_id: entityId, limit, offset, ...windowOf({ from, to }) },
      AbortSignal.timeout(DEADLINE_MS),
    ),
    kindOfEntity(entityId, user, target),
  ]);
  if (!Array.isArray(page?.items)) {
    throw new MemoryUnavailableError('memory answered with an unexpected shape');
  }
  const items = page.items.map((item) => pointOf(item)).filter(Boolean);
  const total = Number.isInteger(page.total) ? page.total : items.length;
  return {
    kind,
    total,
    items,
    nextOffset: offset + page.items.length < total ? offset + page.items.length : null,
  };
}

/** The names a memory lists for its entities, whichever way this Hindsight writes them: a list, a list of objects or a `, ` joined line. */
function entityNamesOf(value) {
  let parts = [];
  if (Array.isArray(value)) {
    parts = value.map((one) =>
      typeof one === 'string' ? one : (one?.canonical_name ?? one?.name),
    );
  } else if (typeof value === 'string') {
    parts = value.split(',');
  }
  return [
    ...new Set(
      parts
        .filter((part) => typeof part === 'string')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

/** The entity a name is, as the index spells it; a trailing `(KIND)` (the table view of Hindsight's graph writes one) is not part of the name. */
const lookUp = (index, name) =>
  index.byName.get(fold(name)) ?? index.byName.get(fold(name.replace(/\s*\([^)]*\)\s*$/, '')));

/** The entities a memory names that the index knows, most specific (least named) first, the hubs left out. */
function resolveEntities(names, index, hubs) {
  return names
    .map((name) => lookUp(index, name))
    .filter((row) => row != null && !hubs.has(row.id))
    .sort((a, b) => a.mentions - b.mentions);
}

/**
 * One memory in full: its text, kind, day, where it came from, the people and things it names, and the memories that share them with it. The theme
 * is the one the catalogue gave it, or none.
 */
async function memoryDetail(id, user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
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
  const [sources, index, members, raw] = await Promise.all([
    lookUpSources(target, [item], deadline),
    entityIndex(target),
    membersOf(user, target),
    catalogueOf(user),
  ]);
  const card = memoryCard({ ...item, id: item.id ?? id }, sources);
  if (card == null) {
    throw new MemoryMapNotFoundError('memory');
  }
  const { authorKey: _author, ...shown } = card;
  const catalogue = readCatalogue(raw);
  const hubs = new Set(hubsOf(index.rows, biggestIsland(catalogue)).map((hub) => hub.id));
  const names = entityNamesOf(item.entities);
  const named = names
    .map((name) => lookUp(index, name))
    .filter((row) => row != null)
    .slice(0, 12);
  const around = resolveEntities(names, index, hubs).slice(0, RELATED_ENTITIES);
  const pages = await Promise.all(
    around.map((row) =>
      memoryGet(
        target,
        '/memories/list',
        { entity_id: row.id, limit: RELATED_PER_ENTITY },
        deadline,
      ).catch(() => null),
    ),
  );
  const shared = new Map();
  for (const page of pages) {
    for (const other of Array.isArray(page?.items) ? page.items : []) {
      if (other?.id === shown.id) {
        continue;
      }
      const point = pointOf(other, RELATED_CHARS);
      if (point == null) {
        continue;
      }
      const seen = shared.get(point.id);
      shared.set(point.id, seen ? { ...seen, shared: seen.shared + 1 } : { ...point, shared: 1 });
    }
  }
  const related = [...shared.values()]
    .sort((a, b) => b.shared - a.shared || String(b.at).localeCompare(String(a.at)))
    .slice(0, MAX_RELATED);
  const themeId = members.memories[shown.id];
  const theme = catalogue.themes.find((one) => one.id === themeId);
  return {
    ...shown,
    removable: isRemovable(shown, 'mine', user),
    theme: theme ? { id: theme.id, name: theme.name } : null,
    entities: named.map((row) => ({ id: row.id, name: row.name })),
    related: related.map(({ shared: _shared, ...point }) => point),
  };
}

/**
 * Search for the map to fly to: the themes and the entities whose names hold the words, and the memories that do. A memory comes with the theme and
 * the entity it sits under, so the map can go down to it. The memories are Hindsight's own substring search of the bank.
 */
async function searchMap(q, user) {
  const target = memoryTarget(user, 'mine');
  if (target == null) {
    throw new MemoryUnavailableError('no memory is configured');
  }
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const needle = fold(q);
  const [raw, members, index, found] = await Promise.all([
    catalogueOf(user),
    membersOf(user, target),
    entityIndex(target),
    memoryGet(
      target,
      '/memories/list',
      { q: escapeLike(q), limit: SEARCH_MEMORIES * 2 },
      deadline,
    ).catch(() => null),
  ]);
  const catalogue = readCatalogue(raw);
  const themes = catalogue.themes
    .filter((theme) => [theme.name, ...theme.aliases].some((name) => fold(name).includes(needle)))
    .sort((a, b) => b.memories - a.memories)
    .slice(0, SEARCH_THEMES)
    .map(({ id, name, memories }) => ({ id, name, memories }));
  const themeName = (id) => {
    const theme = catalogue.themes.find((one) => one.id === id);
    return theme ? { id: theme.id, name: theme.name } : null;
  };
  const entities = index.rows
    .filter((row) => fold(row.name).includes(needle))
    .sort(
      (a, b) =>
        Number(fold(b.name).startsWith(needle)) - Number(fold(a.name).startsWith(needle)) ||
        b.mentions - a.mentions,
    )
    .slice(0, SEARCH_ENTITIES)
    .map((row) => ({
      id: row.id,
      name: row.name,
      mentions: row.mentions,
      kind: kindOf(members, row.name),
      theme: themeName(members.entities[row.name]),
    }));
  const hubs = new Set(hubsOf(index.rows, biggestIsland(catalogue)).map((hub) => hub.id));
  const memories = (Array.isArray(found?.items) ? found.items : [])
    .map((item) => {
      const point = pointOf(item, RELATED_CHARS);
      if (point == null) {
        return null;
      }
      const theme = themeName(members.memories[point.id]);
      const around = resolveEntities(entityNamesOf(item.entities), index, hubs);
      const inTheme = around.find((row) => themeName(members.entities[row.name])?.id === theme?.id);
      const entity = inTheme ?? around[0] ?? null;
      return { ...point, theme, entity: entity ? { id: entity.id, name: entity.name } : null };
    })
    .filter(Boolean)
    .slice(0, SEARCH_MEMORIES);
  return { themes, entities, memories };
}

module.exports = {
  MIN_SEARCH_CHARS,
  MAX_MEMORIES,
  NO_THEME,
  THEME_ID,
  SAFE_ID,
  MemoryMapNotFoundError,
  isMemoryMapConfigured,
  listThemes,
  themeEntities,
  entityMemories,
  memoryDetail,
  searchMap,
  clearMapCaches: () => [entitiesCache, graphCache, membersCache].forEach((cache) => cache.clear()),
};
