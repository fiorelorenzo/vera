// The themes step of the memory cleanup. It keeps, per archive, a catalogue of themes (the islands of the memory map): each has an id that never
// changes, a canonical name and its aliases, and the entities and memories of the archive are assigned to them. The point is that things of one subject end up under one
// theme and not under two synonyms ("Seaview" and "Seaview S.r.l.", a product under two names), and that a run after another keeps the themes, never remakes them.
//
// What is mechanical (no tokens) and what the memory model decides:
//   - an entity is keyed by its name without case, accents, punctuation, articles and legal suffixes (`entityKey`), so "Seaview S.r.l." and "Seaview" are one entity before
//     the model is involved, and a name is matched to a theme's name or alias with its spaces left out too ("Pitch Box" is "Pitchbox");
//   - an entity the catalogue has never seen is first mapped to an existing theme: by name or alias, or because most memories that name it also name entities of one theme
//     (and not about as many of another). Only what no existing theme takes is left;
//   - what is left is grouped into candidate themes by how often its entities occur together (strongest link first, at most `maxCommunityEntities` entities a group,
//     a group of fewer than `minThemeMemories` memories is left for a later run). The model reads batches of them with the few existing themes closest to each
//     (shared words, shared memories) and, for each group, says it belongs to one of those themes, or names a new one, or that it is no subject at all (the owner's own name,
//     a generic word). A new theme whose name is one an existing theme already carries joins that theme: a name is never two themes;
//   - then pairs of themes that look alike (a name contained in the other's, words in common, many memories naming entities of both) are shown to the model in groups of at most
//     `mergeGroupSize`; it answers which are the same subject and the canonical name of each such group. The older theme keeps its id, the others' ids are kept as redirects
//     (`merged`) so a client holding one still finds the theme, their names become aliases. A pair the model judged distinct is not asked again until one of the two has
//     grown by half. Two themes whose names are the same once normalised are merged without asking;
//   - each entity also gets a kind (person, organisation, place, project or other), read by the memory model from its name and the two newest memories that name it, `kindBatch`
//     (150) entities a question, most named first: Hindsight keeps no type for an entity, so the catalogue is where the map's shapes come from. What the model has not judged yet is `other`.
//     A catalogue that has not been backfilled at the current labelling version (`KINDS_VERSION`, kept in the catalogue as `kindsVersion`) has every eligible entity labelled, up to
//     `kindsBackfillMax` a run, `kindConcurrency` questions at a time, the catalogue saved after each answer: a run that is cut short continues where it stopped, and the labels
//     of an earlier version stay on the map until the entity is judged again. The catalogue is marked backfilled only when no eligible entity is left unlabelled; from then on
//     a run labels only the new entities, at most `kindsPerRun`. A failed question ends the labelling of that run (the rest waits for the next) and fails nothing else;
//   - a memory goes to the theme most of its entities vote for (a rare entity weighs more than a common one); an observation with no entity of its own takes those of the memories
//     it was derived from; a memory no theme takes is counted as unthemed, and the memory map shows those as one group.
// Two themes are linked when memories of one name entities of the other: the link's weight is how many different entities (hubs left out) are named across the two.
// A theme's id is made once (`th-` and ten hex digits) and survives renames (a rename is a new name with the old one kept as an alias) and merges (as the survivor). Nothing
// here writes to Hindsight: the step reads the listed memories and writes the catalogue to the cleanup's own directory, from where the memory gate serves it to the head, read only.
//
// Cost: the model is asked at most `candidatesPerRun / placementBatch` placement questions and `mergeGroupsPerRun` merge questions a run, and a run over an archive the
// catalogue already covers asks none (every entity is assigned, every close pair judged), so the first runs on an old archive are the expensive ones.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { normalizeFact } from "./cleanup.mjs";
import { toolInput } from "./consolidate.mjs";

export const THEME_LIMITS = Object.freeze({
  maxEntitiesPerMemory: 20,
  /** An entity named by more than this share of the archive's memories (and more than `commonEntityMin`) links nothing: it can be a theme of its own, never a bridge. */
  commonEntityShare: 0.05,
  commonEntityMin: 20,
  /** An entity joins an existing theme when this share of the memories that name it also name entities of that theme, and the next theme has at most half as many. */
  attachShare: 0.6,
  attachPasses: 3,
  minLinkWeight: 2,
  minCosine: 0.15,
  maxCommunityEntities: 40,
  minThemeMemories: 3,
  candidatesPerRun: 240,
  placementBatch: 8,
  shortlistPerCandidate: 6,
  shortlistMax: 24,
  mergeGroupsPerRun: 30,
  mergeGroupSize: 6,
  mergeMinLink: 3,
  mergeMinShare: 0.3,
  /** Entities the memory model labels with a kind in one run once the catalogue is backfilled, most named first, and how many in one question. */
  kindsPerRun: 1500,
  kindBatch: 150,
  /** Questions about kinds in flight at once. */
  kindConcurrency: 3,
  /** Entities one run labels while the catalogue is not backfilled at `KINDS_VERSION`: a safety cap, the rest waits for the next run. */
  kindsBackfillMax: 40_000,
  /** A question of `kindBatch` entities answers with several thousand tokens, so it waits longer than the other steps' questions. */
  kindModelTimeoutMs: 300_000,
  /** A link between two themes needs this many shared entities to be kept, and the catalogue keeps at most `maxThemeLinks` of them, the strongest first. */
  minThemeLink: 2,
  maxThemeLinks: 400,
  /** A pair judged distinct is asked again when one of its themes has this much more memories than when it was judged. */
  regrow: 0.5,
  maxNameChars: 80,
  maxAliases: 12,
  modelTimeoutMs: 120_000,
});

const LEGAL = new Set(["srl", "srls", "spa", "sas", "snc", "sapa", "ltd", "llc", "inc", "corp", "corporation", "co", "gmbh", "ag", "bv", "sa", "plc", "limited", "incorporated", "company", "ug", "kg"]);
const ARTICLES = new Set(["the", "il", "lo", "la", "le", "gli", "un", "una"]);

/**
 * The key two spellings of one entity share: lower case, accents, punctuation, a leading article and trailing legal suffixes ("S.r.l.", "Inc.") gone, and a dot between
 * letters closed up ("Node.js" is "Nodejs", "S.p.A." is "Spa").
 */
export function entityKey(name) {
  const text = String(name ?? "").replace(/(?<=\p{L})\.(?=\p{L}|\s|$)/gu, "");
  const tokens = normalizeFact(text).split(" ").filter(Boolean);
  while (tokens.length > 1 && ARTICLES.has(tokens[0])) tokens.shift();
  while (tokens.length > 1 && LEGAL.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(" ");
}

/** An entity key with its spaces left out: how a name is matched to a theme's name or alias. */
const compact = (name) => entityKey(name).replace(/ /g, "");
const tokensOf = (name) => new Set(entityKey(name).split(" ").filter((t) => t.length >= 3));

/** A name in lower case with no accents or punctuation, its articles and legal suffixes kept: "General Co" is a company, "General" is no name. */
const plain = (name) => normalizeFact(String(name ?? "")).split(" ").filter(Boolean).join(" ");
/** Names that say nothing of a subject, in English and Italian: what a model writes when it has no name to give. */
const NO_NAMES = new Set(
  [
    "placeholder", "untitled", "unnamed", "no name", "unknown", "undefined", "null", "none", "empty", "to be defined", "tbd", "todo", "not a subject", "no subject",
    "misc", "miscellaneous", "miscellanea", "general", "generic", "other", "others", "various", "mixed", "uncategorized", "uncategorised",
    "theme", "new theme", "topic", "subject", "group", "category", "entity", "entities", "name", "theme name",
    "segnaposto", "senza nome", "senza titolo", "sconosciuto", "nessuno", "vuoto", "da definire", "generale", "generico", "altro", "altri", "varie", "vario", "misto",
    "tema", "nuovo tema", "argomento", "soggetto", "gruppo", "categoria", "nome",
  ].map(plain),
);
/** A counter in place of a name: "Theme 3", "Group 12". */
const COUNTED_NAME = /^(?:theme|topic|subject|group|category|placeholder|tema|argomento|gruppo|categoria) ?\d+$/;

/** Whether a name can be a theme's: it has letters or digits, and says something of the subject. A placeholder shared by every unnamed group would gather them all into one theme. */
export function namesASubject(name) {
  const key = plain(name);
  return compact(name) !== "" && !NO_NAMES.has(key) && !COUNTED_NAME.test(key);
}

const timeOf = (value) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};

/** The entities Hindsight listed for a memory, as written (a list, or a comma-separated string), trimmed and without repeats. */
const rawEntities = (memory) => [...new Set((Array.isArray(memory.entities) ? memory.entities : String(memory.entities ?? "").split(",")).map((e) => String(e).trim()).filter(Boolean))];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The archive as the step reads it

/**
 * The entities and memories of a listing, as the step uses them. Pure.
 *
 * @param {Array<{ id: string, text?: string, fact_type?: string, entities?: string|string[]|null, source_memory_ids?: string[], date?: string, mentioned_at?: string }>} memories
 */
export function buildGraph(memories, limits = THEME_LIMITS) {
  const rows = [];
  const index = new Map();
  /** key -> { key, n, rows: number[], variants: Map<raw, count> } */
  const ents = new Map();
  const add = (at, key, raw) => {
    const row = rows[at];
    if (!key || row.keys.includes(key)) return;
    row.keys.push(key);
    let e = ents.get(key);
    if (!e) ents.set(key, (e = { key, n: 0, rows: [], variants: new Map() }));
    e.n += 1;
    e.rows.push(at);
    if (raw) e.variants.set(raw, (e.variants.get(raw) ?? 0) + 1);
  };
  const pending = [];
  for (const m of memories) {
    const at = Math.max(timeOf(m.date) ?? 0, timeOf(m.mentioned_at) ?? 0) || null;
    const row = { id: m.id, text: String(m.text ?? ""), at, keys: [] };
    const at0 = rows.length;
    index.set(m.id, at0);
    rows.push(row);
    for (const raw of rawEntities(m).slice(0, limits.maxEntitiesPerMemory)) add(at0, entityKey(raw), raw);
    if (row.keys.length === 0 && Array.isArray(m.source_memory_ids) && m.source_memory_ids.length > 0) pending.push([at0, m.source_memory_ids]);
  }
  // An observation (or a merged memory) with no entity of its own is about what its sources are about.
  for (const [at, sources] of pending) {
    const keys = new Set();
    for (const id of sources) for (const key of rows[index.get(id)]?.keys ?? []) keys.add(key);
    for (const key of [...keys].slice(0, limits.maxEntitiesPerMemory)) add(at, key, null);
  }
  const ceiling = Math.max(limits.commonEntityMin, rows.length * limits.commonEntityShare);
  const display = (key) => {
    const variants = [...(ents.get(key)?.variants ?? [])].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]));
    return variants[0]?.[0] ?? key;
  };
  return { rows, ents, hub: (key) => (ents.get(key)?.n ?? 0) > ceiling, display };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The catalogue

/** What an entity is, as the map draws it: one shape each. `other` is also what an entity the model has not judged yet is. */
export const ENTITY_KINDS = Object.freeze(["person", "organisation", "place", "project", "other"]);

/**
 * The labelling version of the kind step: the prompt and what it is shown. A catalogue whose `kindsVersion` is lower has every eligible entity labelled again (the backfill),
 * so a change to how entities are labelled bumps this number.
 */
export const KINDS_VERSION = 2;

const newCatalogue = (bank) => ({ version: 1, bank, seq: 0, updatedAt: null, themes: {}, merged: {}, entities: {}, kinds: {}, kindsVersion: 0, links: [], ignored: {}, distinct: {}, unthemed: { memories: 0, entities: 0 }, lastRun: null });

const bySeq = (a, b) => a.seq - b.seq;
const sortedThemes = (cat) => Object.values(cat.themes).sort(bySeq);
const pairKey = (a, b) => [a, b].sort().join("|");

/** The id a client holds for a theme, followed through merges to the theme that exists now (or null). */
export function resolveTheme(cat, id) {
  let current = id;
  for (let hops = 0; hops < 50 && current in cat.merged; hops += 1) current = cat.merged[current];
  return current in cat.themes ? current : null;
}

/** The compact keys of a theme's name and aliases. */
const namesOf = (theme) => new Set([theme.name, ...theme.aliases].map(compact).filter(Boolean));

/** compact key -> the oldest theme carrying it as its name or an alias. */
function nameIndex(cat) {
  const index = new Map();
  for (const theme of sortedThemes(cat)) for (const key of namesOf(theme)) if (!index.has(key)) index.set(key, theme);
  return index;
}

function addAliases(theme, names, limits) {
  const have = namesOf(theme);
  for (const raw of names) {
    const name = String(raw ?? "").trim().slice(0, limits.maxNameChars);
    const key = compact(name);
    if (!namesASubject(name) || have.has(key) || theme.aliases.length >= limits.maxAliases) continue;
    have.add(key);
    theme.aliases.push(name);
  }
}

/** A new name for a theme: its id stays, and the old name becomes an alias (the new one stops being one). A name that says nothing is refused. Returns whether anything changed. */
export function renameTheme(theme, name, { limits = THEME_LIMITS } = {}) {
  const next = String(name ?? "").trim().slice(0, limits.maxNameChars);
  if (!namesASubject(next) || next === theme.name) return false;
  const sameSubject = compact(next) === compact(theme.name);
  const old = theme.name;
  theme.aliases = theme.aliases.filter((alias) => compact(alias) !== compact(next));
  theme.name = next;
  if (!sameSubject) addAliases(theme, [old], limits);
  return !sameSubject;
}

function createTheme(cat, name, { when, makeId, limits }) {
  let id = makeId();
  while (id in cat.themes || id in cat.merged) id = makeId();
  cat.seq += 1;
  const theme = { id, seq: cat.seq, name: String(name).trim().slice(0, limits.maxNameChars), aliases: [], createdAt: when, updatedAt: when };
  cat.themes[id] = theme;
  return theme;
}

/** `ids` into the oldest of them: entities follow, names become aliases, the ids go to `merged`. Returns the survivor and how many themes went. */
function mergeThemes(cat, ids, { name, when, limits }) {
  const group = [...new Set(ids)].map((id) => cat.themes[id]).filter(Boolean).sort(bySeq);
  const [keep, ...rest] = group;
  if (!keep || rest.length === 0) return { keep, removed: 0, renamed: false };
  for (const other of rest) {
    for (const [key, id] of Object.entries(cat.entities)) if (id === other.id) cat.entities[key] = keep.id;
    addAliases(keep, [other.name, ...other.aliases], limits);
    for (const [from, to] of Object.entries(cat.merged)) if (to === other.id) cat.merged[from] = keep.id;
    cat.merged[other.id] = keep.id;
    delete cat.themes[other.id];
    for (const pair of Object.keys(cat.distinct)) if (pair.split("|").includes(other.id)) delete cat.distinct[pair];
  }
  const renamed = name ? renameTheme(keep, name, { limits }) : false;
  keep.updatedAt = when;
  return { keep, removed: rest.length, renamed };
}

/**
 * Themes an earlier run made under a name that says nothing are taken apart: their entities are free again, so this run places each where it belongs (an existing theme, or
 * one of its own), and what it does not reach stays unthemed until the next. A client holding the theme's id, or one merged into it, finds no theme. Such a name is taken
 * off the aliases of the other themes too, or it would go on gathering entities there.
 */
function dropNamelessThemes(cat) {
  let dropped = 0;
  for (const theme of sortedThemes(cat)) {
    if (namesASubject(theme.name)) {
      theme.aliases = theme.aliases.filter(namesASubject);
      continue;
    }
    for (const [key, id] of Object.entries(cat.entities)) if (id === theme.id) delete cat.entities[key];
    for (const [from, to] of Object.entries(cat.merged)) if (to === theme.id) delete cat.merged[from];
    for (const pair of Object.keys(cat.distinct)) if (pair.split("|").includes(theme.id)) delete cat.distinct[pair];
    delete cat.themes[theme.id];
    dropped += 1;
  }
  return dropped;
}

/** Themes whose canonical name is another's name or alias are one subject: merged without asking. */
function mergeSameNames(cat, { when, limits }, counts) {
  for (let changed = true; changed;) {
    changed = false;
    const index = new Map();
    for (const theme of sortedThemes(cat)) for (const key of namesOf(theme)) index.set(key, [...(index.get(key) ?? []), theme.id]);
    for (const theme of sortedThemes(cat)) {
      const twins = (index.get(compact(theme.name)) ?? []).filter((id) => id !== theme.id);
      if (twins.length === 0) continue;
      const done = mergeThemes(cat, [theme.id, ...twins], { name: null, when, limits });
      counts.themesMerged += done.removed;
      changed = true;
      break;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Assigning

/** Existing themes take entities no theme has: by name or alias, or by where the memories that name the entity also point. Returns how many entities moved. */
function attachEntities(cat, graph, limits) {
  let total = 0;
  for (let pass = 0; pass < limits.attachPasses; pass += 1) {
    const names = nameIndex(cat);
    const snapshot = { ...cat.entities };
    const additions = [];
    for (const e of graph.ents.values()) {
      if (snapshot[e.key] || cat.ignored[e.key]) continue;
      const named = names.get(e.key.replace(/ /g, ""));
      if (named) {
        additions.push([e.key, named.id]);
        continue;
      }
      if (graph.hub(e.key)) continue;
      const votes = new Map();
      for (const ri of e.rows) {
        const seen = new Set();
        for (const k of graph.rows[ri].keys) {
          const id = k === e.key ? null : snapshot[k];
          if (id && !seen.has(id)) {
            seen.add(id);
            votes.set(id, (votes.get(id) ?? 0) + 1);
          }
        }
      }
      const ranked = [...votes].sort((a, b) => b[1] - a[1] || cat.themes[a[0]].seq - cat.themes[b[0]].seq);
      if (ranked.length === 0) continue;
      const [id, best] = ranked[0];
      if (best / e.n >= limits.attachShare && (ranked[1]?.[1] ?? 0) * 2 <= best) additions.push([e.key, id]);
    }
    if (additions.length === 0) break;
    for (const [key, id] of additions) cat.entities[key] = id;
    total += additions.length;
  }
  return total;
}

/** The candidate themes: the entities no theme has, grouped by how often they occur together, largest first. */
function candidateGroups(cat, graph, limits) {
  const free = [...graph.ents.values()].filter((e) => !cat.entities[e.key] && !cat.ignored[e.key]).sort((a, b) => a.key.localeCompare(b.key));
  const slot = new Map(free.map((e, i) => [e.key, i]));
  const pairs = new Map();
  for (const row of graph.rows) {
    const keys = row.keys.filter((k) => slot.has(k) && !graph.hub(k)).map((k) => slot.get(k)).sort((a, b) => a - b);
    for (let x = 0; x < keys.length; x += 1) for (let y = x + 1; y < keys.length; y += 1) pairs.set(keys[x] * free.length + keys[y], (pairs.get(keys[x] * free.length + keys[y]) ?? 0) + 1);
  }
  const edges = [];
  for (const [pair, w] of pairs) {
    const i = Math.floor(pair / free.length);
    const j = pair % free.length;
    const cosine = w / Math.sqrt(free[i].n * free[j].n);
    if (w >= limits.minLinkWeight && cosine >= limits.minCosine) edges.push([i, j, cosine]);
  }
  edges.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1]);
  const parent = free.map((_, i) => i);
  const size = free.map(() => 1);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const [i, j] of edges) {
    const a = find(i);
    const b = find(j);
    if (a === b || size[a] + size[b] > limits.maxCommunityEntities) continue;
    parent[b] = a;
    size[a] += size[b];
  }
  const groups = new Map();
  free.forEach((e, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(e);
  });
  const out = [];
  for (const members of groups.values()) {
    members.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
    const rows = [...new Set(members.flatMap((e) => e.rows))];
    if (rows.length >= limits.minThemeMemories) out.push({ entities: members, rows });
  }
  return out.sort((a, b) => b.rows.length - a.rows.length || a.entities[0].key.localeCompare(b.entities[0].key));
}

/**
 * What the catalogue says of each memory and theme right now: every memory goes to the theme most of its entities vote for (an entity named by many memories weighs
 * less), and each theme gets its counts, its dates and its main entities.
 */
function derive(cat, graph) {
  const stats = new Map(Object.keys(cat.themes).map((id) => [id, { entities: 0, memories: 0, firstSeen: null, lastSeen: null, top: [] }]));
  for (const e of [...graph.ents.values()].sort((a, b) => b.n - a.n || a.key.localeCompare(b.key))) {
    const s = stats.get(cat.entities[e.key]);
    if (!s) continue;
    s.entities += 1;
    if (s.top.length < 8) s.top.push(e.key);
  }
  const rowTheme = graph.rows.map((row) => {
    const votes = new Map();
    for (const key of row.keys) {
      const id = cat.entities[key];
      if (id && stats.has(id)) votes.set(id, (votes.get(id) ?? 0) + 1 / Math.log(2 + graph.ents.get(key).n));
    }
    let best = null;
    for (const [id, w] of votes) if (best === null || w > best[1] + 1e-9 || (Math.abs(w - best[1]) <= 1e-9 && cat.themes[id].seq < cat.themes[best[0]].seq)) best = [id, w];
    return best?.[0] ?? null;
  });
  graph.rows.forEach((row, i) => {
    const s = stats.get(rowTheme[i]);
    if (!s) return;
    s.memories += 1;
    if (row.at !== null) {
      s.firstSeen = s.firstSeen === null ? row.at : Math.min(s.firstSeen, row.at);
      s.lastSeen = s.lastSeen === null ? row.at : Math.max(s.lastSeen, row.at);
    }
  });
  return { rowTheme, stats };
}

/**
 * The links between themes: a memory of one theme that names an entity of another is evidence they share it, and a link's weight is how many different entities (a hub is
 * none) are shared that way, whichever theme the memory is in. Weak links (under `minThemeLink`) are dropped and at most `maxThemeLinks` strongest are kept.
 */
function themeLinks(cat, graph, rowTheme, stats, limits) {
  const shared = new Map();
  graph.rows.forEach((row, i) => {
    const own = rowTheme[i];
    if (!own) return;
    for (const key of row.keys) {
      const other = cat.entities[key];
      if (!other || other === own || !stats.has(other) || graph.hub(key)) continue;
      const pair = pairKey(own, other);
      let keys = shared.get(pair);
      if (!keys) shared.set(pair, (keys = new Set()));
      keys.add(key);
    }
  });
  return [...shared]
    .map(([pair, keys]) => ({ a: pair.split("|")[0], b: pair.split("|")[1], weight: keys.size }))
    .filter((link) => link.weight >= limits.minThemeLink)
    .sort((x, y) => y.weight - x.weight || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
    .slice(0, limits.maxThemeLinks);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The memory model

export const PLACE_TOOL = Object.freeze({
  name: "record_placements",
  description: "Record, for every numbered group, which theme it belongs to.",
  input_schema: {
    type: "object",
    properties: {
      placements: {
        type: "array",
        items: {
          type: "object",
          properties: {
            group: { type: "string", description: "The group's number, for example G1." },
            theme: { type: "string", description: "The id of the listed theme this group is about, when it is the same subject. Empty when it is a new subject." },
            name: { type: "string", description: "For a new subject: its name, short, as the people who talk about it would say it." },
            aliases: { type: "array", items: { type: "string" }, description: "Other names the group's entities show for this subject." },
            notASubject: { type: "boolean", description: "True when the group is not a subject anyone would browse: a generic word, a tool every memory mentions, the assistant itself." },
          },
          required: ["group"],
        },
      },
    },
    required: ["placements"],
  },
});

export const THEME_MERGE_TOOL = Object.freeze({
  name: "record_theme_merges",
  description: "Record the themes that are one subject, each set with the one name it should have. An empty list when no two are the same subject.",
  input_schema: {
    type: "object",
    properties: {
      merges: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ids: { type: "array", items: { type: "string" }, description: "The ids of the themes that are one subject, two or more." },
            name: { type: "string", description: "The name the one theme should have: one of theirs, or a better one." },
          },
          required: ["ids", "name"],
        },
      },
    },
    required: ["merges"],
  },
});

export const KIND_TOOL = Object.freeze({
  name: "record_entity_kinds",
  description: "Record, for every numbered entity, what kind of thing it is.",
  input_schema: {
    type: "object",
    properties: {
      kinds: {
        type: "array",
        items: {
          type: "object",
          properties: {
            entity: { type: "string", description: "The entity's number, for example E1." },
            kind: { type: "string", enum: [...ENTITY_KINDS], description: "What it is." },
          },
          required: ["entity", "kind"],
        },
      },
    },
    required: ["kinds"],
  },
});

const KIND_SYSTEM = [
  "You label the people and things a personal assistant remembers, so that a map can draw each kind with its own shape.",
  "You are given numbered entities, each with how many memories name it and the newest two that do. For each say what it is:",
  "person (a human being named as an individual, even by a first name alone),",
  "organisation (a company, a team, a school, a public body, a brand that acts as one; a company the memories name as a client, supplier, employer or counterpart is one even when the memory is about its website, account or invoices; so is a brand that sells a service people sign in to, such as an online platform or a SaaS),",
  "place (a city, a country, an address, a building, a venue),",
  "project (a product, an app, a repository, an initiative or a piece of work that the person or their team builds or runs),",
  "or other (a programming language, a database, a library, a protocol, a file format, a technology, a concept, an event, a date, a document, an object, anything that is none of the four).",
  "Judge by what the memories say the entity is, not by how its name looks. When unsure answer other.",
  `Answer only by calling ${KIND_TOOL.name}, with one entry for every entity.`,
].join(" ");

const PLACE_SYSTEM = [
  "You keep the catalogue of themes of a personal assistant's long-term memory. A theme is a subject a person would browse: a client, a project, a product, a person, a place, a recurring activity.",
  "You are given numbered groups of entities that occur together in the memories, each with a few of its memories, and the existing themes closest to them.",
  "For each group: when it is the same subject as an existing theme (a synonym, another spelling, the same product under another name, a part of the same project), give that theme's id and no name.",
  "Otherwise give it a name for a new theme: short, the name people use, in the language of its memories, never a vague one such as Miscellaneous or General.",
  "Two spellings or synonyms are one theme, never two. When a group is no subject at all (a generic word, a tool every memory mentions, the assistant itself), mark it notASubject.",
  `Answer only by calling ${PLACE_TOOL.name}, with one entry for every group.`,
].join(" ");

const THEME_MERGE_SYSTEM = [
  "You keep the catalogue of themes of a personal assistant's long-term memory. A theme is a subject a person would browse: a client, a project, a product, a person, a place, a recurring activity.",
  "You are given themes that look alike. Find the ones that are the same subject, so that things of one subject are never under two themes: a synonym, another spelling, a company with and without its legal suffix, one product under two names.",
  "For each set of themes that are one subject write the name the one theme should have: one of their names, or a better one.",
  "Do not merge themes that only share a topic or are related, such as a client and one of its projects, or two products of one company. When in doubt, leave them apart.",
  `Answer only by calling ${THEME_MERGE_TOOL.name}.`,
].join(" ");

const clip = (text, n) => {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

const themeLine = (theme, stat, graph) =>
  `${theme.id}: ${theme.name}${theme.aliases.length > 0 ? `; also called: ${theme.aliases.slice(0, 6).join(", ")}` : ""}${stat?.top.length > 0 ? `; entities: ${stat.top.slice(0, 5).map(graph.display).join(", ")}` : ""}`;

/** The request for one batch of candidate groups: `numbered` is `[{ label, group }]`, `shown` the existing themes to choose from. */
export function placementRequest(numbered, shown, stats, graph) {
  const themes = shown.length > 0 ? shown.map((theme) => themeLine(theme, stats.get(theme.id), graph)).join("\n") : "(none close to these groups)";
  const groups = numbered
    .map(({ label, group }) => {
      const samples = group.rows
        .slice()
        .sort((a, b) => (graph.rows[b].at ?? 0) - (graph.rows[a].at ?? 0) || a - b)
        .slice(0, 2)
        .map((ri) => `"${clip(graph.rows[ri].text, 160)}"`)
        .join(" | ");
      return `${label}: entities: ${group.entities.slice(0, 12).map((e) => `${graph.display(e.key)} (${e.n})`).join(", ")}; memories: ${samples}`;
    })
    .join("\n");
  return { system: PLACE_SYSTEM, messages: [{ role: "user", content: `Existing themes:\n${themes}\n\nGroups:\n${groups}` }], tools: [PLACE_TOOL], toolChoice: PLACE_TOOL.name, maxTokens: 3000 };
}

/** Output tokens one entity's entry takes, and the margin on top, so that a full batch never truncates. */
const KIND_TOKENS_PER_ENTITY = 25;
const KIND_TOKENS_MARGIN = 400;
/** How many memories of an entity the model reads, and how long each is. */
const KIND_MEMORIES = 2;
const KIND_MEMORY_CHARS = 140;

/** The rows of an entity that are newest first, at most `KIND_MEMORIES` of them (a tie goes to the earlier row). */
function newestRows(entity, graph) {
  const top = [];
  for (const ri of entity.rows) {
    const at = graph.rows[ri].at ?? 0;
    let place = top.length;
    while (place > 0 && (graph.rows[top[place - 1]].at ?? 0) < at) place -= 1;
    if (place < KIND_MEMORIES) top.splice(place, 0, ri);
    if (top.length > KIND_MEMORIES) top.pop();
  }
  return top;
}

/** The request for one batch of entities to label: `numbered` is `[{ label, entity }]` with `entity` an entry of the graph's entities. */
export function kindsRequest(numbered, graph) {
  const lines = numbered
    .map(({ label, entity }) => `${label}: ${graph.display(entity.key)} (${entity.n}); memories: ${newestRows(entity, graph).map((ri) => `"${clip(graph.rows[ri].text, KIND_MEMORY_CHARS)}"`).join(" | ")}`)
    .join("\n");
  return { system: KIND_SYSTEM, messages: [{ role: "user", content: `Entities:\n${lines}` }], tools: [KIND_TOOL], toolChoice: KIND_TOOL.name, maxTokens: numbered.length * KIND_TOKENS_PER_ENTITY + KIND_TOKENS_MARGIN };
}

/** The kinds of an answer that pass the checks: only labels of the batch, each once; a kind the model made up is `other`. Returns `Map<label, kind>`. */
export function checkKinds(labels, input) {
  const known = new Set(labels);
  const out = new Map();
  for (const one of Array.isArray(input?.kinds) ? input.kinds : []) {
    const label = String(one?.entity ?? "");
    if (!known.has(label) || out.has(label)) continue;
    out.set(label, ENTITY_KINDS.includes(one?.kind) ? one.kind : "other");
  }
  return out;
}

/** The request for one set of themes that look alike. */
export function themeMergeRequest(group, stats, graph) {
  const lines = group.map((theme) => `${themeLine(theme, stats.get(theme.id), graph)}; memories: ${stats.get(theme.id)?.memories ?? 0}`).join("\n");
  return { system: THEME_MERGE_SYSTEM, messages: [{ role: "user", content: `Themes:\n${lines}` }], tools: [THEME_MERGE_TOOL], toolChoice: THEME_MERGE_TOOL.name, maxTokens: 2000 };
}

/** The merges of an answer that pass the checks: ids of the group only, each in one merge, two or more. Each is `{ ids, name }`. */
export function checkThemeMerges(group, input, { limits = THEME_LIMITS } = {}) {
  const known = new Set(group.map((t) => t.id));
  const used = new Set();
  const out = [];
  for (const merge of Array.isArray(input?.merges) ? input.merges : []) {
    const ids = [...new Set((Array.isArray(merge?.ids) ? merge.ids : []).map(String))];
    if (ids.length < 2 || ids.some((id) => !known.has(id) || used.has(id))) continue;
    for (const id of ids) used.add(id);
    const name = typeof merge?.name === "string" ? merge.name.trim().slice(0, limits.maxNameChars) : "";
    out.push({ ids, name });
  }
  return out;
}

/** The existing themes closest to a candidate: shared words with its entities, and the memories that name its entities and the theme's. */
function shortlist(candidate, cat, graph, stats, limits) {
  const words = new Set(candidate.entities.slice(0, 12).flatMap((e) => [...tokensOf(e.key)]));
  const touching = new Map();
  for (const ri of candidate.rows) {
    const seen = new Set();
    for (const key of graph.rows[ri].keys) {
      const id = cat.entities[key];
      if (id && !seen.has(id)) {
        seen.add(id);
        touching.set(id, (touching.get(id) ?? 0) + 1);
      }
    }
  }
  const scored = [];
  for (const theme of sortedThemes(cat)) {
    const own = new Set([theme.name, ...theme.aliases, ...(stats.get(theme.id)?.top ?? [])].flatMap((n) => [...tokensOf(n)]));
    let shared = 0;
    for (const w of words) if (own.has(w)) shared += 1;
    const score = (touching.get(theme.id) ?? 0) + 2 * shared;
    if (score > 0) scored.push([theme, score]);
  }
  return scored.sort((a, b) => b[1] - a[1] || a[0].seq - b[0].seq).slice(0, limits.shortlistPerCandidate).map(([theme]) => theme);
}

/** Pairs of themes worth asking about, grouped (strongest first, at most `mergeGroupSize`): similar names, or many memories naming entities of both. */
function mergeGroups(cat, graph, stats, rowTheme, limits) {
  const themes = sortedThemes(cat);
  const links = new Map();
  rowTheme.forEach((_, i) => {
    const ids = [...new Set(graph.rows[i].keys.map((k) => cat.entities[k]).filter((id) => id && stats.has(id)))].sort();
    for (let x = 0; x < ids.length; x += 1) for (let y = x + 1; y < ids.length; y += 1) links.set(pairKey(ids[x], ids[y]), (links.get(pairKey(ids[x], ids[y])) ?? 0) + 1);
  });
  const forms = new Map(themes.map((t) => [t.id, [t.name, ...t.aliases].map((n) => ({ c: compact(n), tokens: tokensOf(n) })).filter((f) => f.c)]));
  const similar = (a, b) => {
    let found = 0;
    for (const fa of forms.get(a.id)) {
      for (const fb of forms.get(b.id)) {
        if (fa.c === fb.c || (Math.min(fa.c.length, fb.c.length) >= 5 && (fa.c.includes(fb.c) || fb.c.includes(fa.c)))) return 1;
        if (found === 0.8) continue;
        let shared = 0;
        for (const t of fa.tokens) if (fb.tokens.has(t)) shared += 1;
        if (shared > 0 && shared / (fa.tokens.size + fb.tokens.size - shared) >= 0.5) found = 0.8;
      }
    }
    return found;
  };
  const edges = [];
  for (let i = 0; i < themes.length; i += 1) {
    for (let j = i + 1; j < themes.length; j += 1) {
      const a = themes[i];
      const b = themes[j];
      const judged = cat.distinct[pairKey(a.id, b.id)];
      const ma = stats.get(a.id).memories;
      const mb = stats.get(b.id).memories;
      if (judged && ma <= (judged[a.id] ?? 0) * (1 + limits.regrow) && mb <= (judged[b.id] ?? 0) * (1 + limits.regrow)) continue;
      const link = links.get(pairKey(a.id, b.id)) ?? 0;
      const share = link / Math.max(1, Math.min(ma, mb));
      const name = similar(a, b);
      const score = Math.max(name, link >= limits.mergeMinLink && share >= limits.mergeMinShare ? 0.5 + share / 2 : 0);
      if (score > 0) edges.push([i, j, score]);
    }
  }
  edges.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1]);
  const parent = themes.map((_, i) => i);
  const size = themes.map(() => 1);
  const best = themes.map(() => 0);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const [i, j, score] of edges) {
    const a = find(i);
    const b = find(j);
    if (a === b || size[a] + size[b] > limits.mergeGroupSize) continue;
    parent[b] = a;
    size[a] += size[b];
    best[a] = Math.max(best[a], best[b], score);
  }
  const groups = new Map();
  themes.forEach((theme, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(theme);
  });
  return [...groups].filter(([, members]) => members.length >= 2).sort((a, b) => best[b[0]] - best[a[0]] || a[1][0].seq - b[1][0].seq).map(([, members]) => members);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The step

const defaultMakeId = () => `th-${randomBytes(5).toString("hex")}`;

/**
 * The themes step over one archive's valid memories. Reads the catalogue from `store`, maps entities and memories to themes (asking `callModel` only for what is new and for
 * pairs of themes that look alike), writes the catalogue after every model answer and the members at the end, and returns what the run adds to its report. Writes nothing to Hindsight.
 *
 * @param {object} args
 * @param {string} args.bank
 * @param {Array<object>} args.memories - the bank's valid memories as listed (world, experience and observation).
 * @param {(request: object) => Promise<{ content: object[], stopReason: string|null }>} args.callModel - the memory model, its model id already set.
 * @param {ReturnType<typeof createThemeStore>} args.store
 * @returns {Promise<{ counts: object, failures: string[] }>}
 */
export async function mapThemes({ bank, memories, callModel, store, now = Date.now, limits = THEME_LIMITS, makeId = defaultMakeId, log = () => {} }) {
  const cat = store.read(bank) ?? newCatalogue(bank);
  const graph = buildGraph(memories, limits);
  const when = () => new Date(now()).toISOString();
  const counts = { themes: 0, themesCreated: 0, themesMerged: 0, themesRenamed: 0, themesDropped: 0, themeEntities: 0, themeMemories: 0, memoriesUnthemed: 0, themesPending: 0, themeModelCalls: 0, kindsAssigned: 0, kindsPending: 0, kindModelCalls: 0, kindsBackfill: false };
  const failures = [];
  const ask = async (request) => {
    counts.themeModelCalls += 1;
    return callModel({ ...request, timeoutMs: limits.modelTimeoutMs });
  };
  const save = () => {
    cat.updatedAt = when();
    store.write(bank, cat);
  };

  counts.themesDropped = dropNamelessThemes(cat);
  attachEntities(cat, graph, limits);
  mergeSameNames(cat, { when: when(), limits }, counts);

  // New subjects: candidate groups, the model placing each into an existing theme or naming a new one.
  const all = candidateGroups(cat, graph, limits);
  const candidates = all.slice(0, limits.candidatesPerRun);
  counts.themesPending = all.length - candidates.length;
  for (let i = 0; i < candidates.length; i += limits.placementBatch) {
    const batch = candidates.slice(i, i + limits.placementBatch);
    // An earlier batch may have taken some of these entities' neighbours, and made themes later ones belong to.
    const { stats } = derive(cat, graph);
    const numbered = batch.map((group, n) => ({ label: `G${n + 1}`, group }));
    const shown = new Map();
    for (const { group } of numbered) for (const theme of shortlist(group, cat, graph, stats, limits)) if (shown.size < limits.shortlistMax) shown.set(theme.id, theme);
    let answer;
    try {
      answer = await ask(placementRequest(numbered, [...shown.values()], stats, graph));
    } catch (err) {
      failures.push(`model: ${err.message}`);
      counts.themesPending += batch.length;
      continue;
    }
    const placements = toolInput(answer, PLACE_TOOL.name)?.placements;
    const byLabel = new Map(numbered.map((n) => [n.label, n.group]));
    const decided = new Set();
    for (const p of Array.isArray(placements) ? placements : []) {
      const group = byLabel.get(String(p?.group));
      if (!group || decided.has(p.group)) continue;
      const keys = group.entities.map((e) => e.key);
      const variants = group.entities.slice(0, 3).map((e) => graph.display(e.key));
      const aliases = Array.isArray(p.aliases) ? p.aliases : [];
      const chosen = typeof p.theme === "string" && shown.has(p.theme) ? cat.themes[resolveTheme(cat, p.theme)] : null;
      // A name that says nothing, or a group's own label, is no answer: the group stays pending and the next run asks again.
      const name = typeof p.name === "string" && namesASubject(p.name) && !byLabel.has(p.name.trim()) ? p.name.trim() : "";
      let theme = null;
      if (p.notASubject === true) {
        for (const key of keys) cat.ignored[key] = when();
        decided.add(p.group);
        continue;
      }
      if (chosen) {
        theme = chosen;
      } else if (name) {
        theme = nameIndex(cat).get(compact(name)) ?? null;
        if (!theme) {
          theme = createTheme(cat, name, { when: when(), makeId, limits });
          counts.themesCreated += 1;
        }
      }
      if (!theme) continue;
      decided.add(p.group);
      for (const key of keys) cat.entities[key] = theme.id;
      addAliases(theme, [...variants, ...aliases], limits);
      theme.updatedAt = when();
    }
    counts.themesPending += batch.length - decided.size;
    save();
  }
  // Entities still free may now sit next to a theme made in this run.
  attachEntities(cat, graph, limits);

  // Themes that are one subject under two names.
  mergeSameNames(cat, { when: when(), limits }, counts);
  // The groups are disjoint, so merging inside one leaves the others as they were: they are found once and the first `mergeGroupsPerRun` are asked.
  const looked = derive(cat, graph);
  for (const group of mergeGroups(cat, graph, looked.stats, looked.rowTheme, limits).slice(0, limits.mergeGroupsPerRun)) {
    const stats = looked.stats;
    let answer;
    try {
      answer = await ask(themeMergeRequest(group, stats, graph));
    } catch (err) {
      failures.push(`model: ${err.message}`);
      // The group is not marked: the next run asks again. Stop here, a model that fails once will fail the rest as well.
      break;
    }
    const input = toolInput(answer, THEME_MERGE_TOOL.name);
    if (input === null) {
      failures.push("model: no usable answer about themes that look alike");
      break;
    }
    const merges = checkThemeMerges(group, input, { limits });
    for (const merge of merges) {
      const done = mergeThemes(cat, merge.ids, { name: merge.name, when: when(), limits });
      counts.themesMerged += done.removed;
      if (done.renamed) counts.themesRenamed += 1;
      log({ level: "info", msg: "memory cleanup merged themes", theme: done.keep?.id, themes: merge.ids.length });
    }
    // Every pair of the group the model did not join is judged distinct, at the sizes it saw.
    for (let x = 0; x < group.length; x += 1) {
      for (let y = x + 1; y < group.length; y += 1) {
        const [a, b] = [group[x], group[y]];
        if (!(a.id in cat.themes) || !(b.id in cat.themes)) continue;
        cat.distinct[pairKey(a.id, b.id)] = { [a.id]: stats.get(a.id).memories, [b.id]: stats.get(b.id).memories };
      }
    }
    save();
  }

  // What each entity is, `kindBatch` entities a question, most named first. A catalogue not backfilled at `KINDS_VERSION` labels every eligible entity (up to `kindsBackfillMax`),
  // the labels of the earlier version kept aside until the entity is judged again so the map keeps its shapes; afterwards only the new ones, `kindsPerRun` a run.
  const backfilling = (cat.kindsVersion ?? 0) < KINDS_VERSION;
  counts.kindsBackfill = backfilling;
  if (backfilling && cat.kindsPass !== KINDS_VERSION) {
    if (Object.keys(cat.kinds).length > 0) cat.kindsStale = cat.kinds;
    cat.kinds = {};
    cat.kindsPass = KINDS_VERSION;
  }
  const unkinded = [...graph.ents.values()]
    .filter((e) => !(e.key in cat.kinds) && !cat.ignored[e.key] && !graph.hub(e.key))
    .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  const toKind = unkinded.slice(0, backfilling ? limits.kindsBackfillMax : limits.kindsPerRun);
  counts.kindsPending = unkinded.length - toKind.length;
  const batches = [];
  for (let i = 0; i < toKind.length; i += limits.kindBatch) batches.push(toKind.slice(i, i + limits.kindBatch));
  let nextBatch = 0;
  let stopped = false;
  const labelBatches = async () => {
    while (!stopped && nextBatch < batches.length) {
      const batch = batches[nextBatch++];
      const numbered = batch.map((entity, n) => ({ label: `E${n + 1}`, entity }));
      let answer;
      try {
        counts.kindModelCalls += 1;
        answer = await callModel({ ...kindsRequest(numbered, graph), timeoutMs: limits.kindModelTimeoutMs });
      } catch (err) {
        failures.push(`model: ${err.message}`);
        counts.kindsPending += batch.length;
        stopped = true;
        return;
      }
      const kinds = checkKinds(numbered.map((n) => n.label), toolInput(answer, KIND_TOOL.name));
      for (const { label, entity } of numbered) {
        const kind = kinds.get(label);
        if (kind) {
          cat.kinds[entity.key] = kind;
          counts.kindsAssigned += 1;
        } else {
          counts.kindsPending += 1;
        }
      }
      // Saved after each answer: a run that is cut short continues from here.
      save();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limits.kindConcurrency, batches.length) }, labelBatches));
  for (; nextBatch < batches.length; nextBatch += 1) counts.kindsPending += batches[nextBatch].length;
  if (backfilling && counts.kindsPending === 0) {
    // Nothing eligible is left: a label of the earlier version stays only for an entity that is not asked about (a hub, an ignored one, one no longer listed).
    cat.kinds = { ...cat.kindsStale, ...cat.kinds };
    cat.kindsVersion = KINDS_VERSION;
    delete cat.kindsStale;
    delete cat.kindsPass;
    save();
  }

  const { rowTheme, stats } = derive(cat, graph);
  cat.links = themeLinks(cat, graph, rowTheme, stats, limits);
  const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
  for (const theme of Object.values(cat.themes)) {
    const s = stats.get(theme.id);
    Object.assign(theme, { entities: s.entities, memories: s.memories, firstSeen: iso(s.firstSeen), lastSeen: iso(s.lastSeen), top: s.top.map(graph.display) });
  }
  const members = { bank, updatedAt: when(), entities: {}, kinds: {}, memories: {} };
  for (const e of graph.ents.values()) {
    const kind = cat.kinds[e.key] ?? cat.kindsStale?.[e.key];
    if (kind) for (const raw of e.variants.keys()) members.kinds[raw] = kind;
    const id = cat.entities[e.key];
    if (!id || !(id in cat.themes)) continue;
    for (const raw of e.variants.keys()) members.entities[raw] = id;
  }
  graph.rows.forEach((row, i) => {
    if (rowTheme[i]) members.memories[row.id] = rowTheme[i];
  });
  counts.themes = [...stats.values()].filter((s) => s.memories > 0).length;
  counts.themeEntities = Object.keys(members.entities).length;
  counts.themeMemories = Object.keys(members.memories).length;
  counts.memoriesUnthemed = graph.rows.length - counts.themeMemories;
  cat.unthemed = { memories: counts.memoriesUnthemed, entities: graph.ents.size - [...graph.ents.keys()].filter((k) => cat.entities[k] in cat.themes).length };
  cat.lastRun = { at: when(), ...counts };
  save();
  store.writeMembers(bank, members);
  return { counts, failures };
}

/**
 * `mapThemes` in a worker thread (`themes-worker.mjs`), for the memory gate's process: the step is 10 to 20 seconds of CPU on a large archive and the gate must keep
 * answering meanwhile. The worker works on the catalogue files of `store` (a `createThemeStore`), and each model call is made here, by `callModel`, on the worker's behalf.
 */
export function mapThemesOffThread({ bank, memories, callModel, store, now = Date.now, limits = THEME_LIMITS, log = () => {} }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./themes-worker.mjs", import.meta.url), { workerData: { bank, memories, dir: store.dir, limits: { ...limits }, clockOffset: now() - Date.now() } });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    worker.on("message", (message) => {
      if (message.kind === "model") {
        callModel(message.request).then(
          (answer) => worker.postMessage({ call: message.call, answer }),
          (err) => worker.postMessage({ call: message.call, error: err?.message ?? String(err) }),
        );
      } else if (message.kind === "log") {
        log(message.entry);
      } else if (message.kind === "done") {
        finish(resolve, message.done);
      } else if (message.kind === "failed") {
        finish(reject, new Error(message.error));
      }
    });
    worker.once("error", (err) => finish(reject, err));
    worker.once("exit", (code) => finish(reject, new Error(`the themes worker stopped with code ${code}`)));
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Where it lives

const safe = (bank) => encodeURIComponent(bank);

/**
 * The catalogue's files under `dir`: `<bank>.json` (the catalogue, with what the next run needs: entity assignments, ignored entities, judged pairs) and
 * `<bank>.members.json` (which theme each entity spelling and each memory belongs to). A file that is missing or does not parse is no catalogue.
 */
export function createThemeStore(dir) {
  const readJson = (name) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return null;
    }
  };
  const writeJson = (name, value) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${name}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(tmp, join(dir, name));
  };
  return {
    /** Where the files are, for a worker thread to open its own store. */
    dir,
    /** The whole catalogue as a run keeps it, or null. */
    read(bank) {
      const file = readJson(`${safe(bank)}.json`);
      if (!file || file.version !== 1 || typeof file.themes !== "object") return null;
      return { ...newCatalogue(bank), ...file };
    },
    write(bank, cat) {
      writeJson(`${safe(bank)}.json`, cat);
    },
    writeMembers(bank, members) {
      writeJson(`${safe(bank)}.members.json`, members);
    },
    /** What the memory gate serves the head: the themes with their counts, the redirects of merged ids and the leftovers, never the run's internals. */
    catalogue(bank) {
      const file = this.read(bank);
      if (!file) return { bank, updatedAt: null, themes: [], merged: {}, unthemed: null, links: [] };
      const themes = Object.values(file.themes)
        .sort(bySeq)
        .map(({ id, name, aliases, createdAt, updatedAt, entities, memories, firstSeen, lastSeen, top }) => ({ id, name, aliases, createdAt, updatedAt, entities: entities ?? 0, memories: memories ?? 0, firstSeen: firstSeen ?? null, lastSeen: lastSeen ?? null, top: top ?? [] }));
      return { bank, updatedAt: file.updatedAt, themes, merged: file.merged, unthemed: file.unthemed, links: file.links };
    },
    /** When the themes of a bank's memories last changed, in milliseconds, or 0: a look that reads nothing. */
    changedAt(bank) {
      try {
        return statSync(join(dir, `${safe(bank)}.members.json`)).mtimeMs;
      } catch {
        return 0;
      }
    },
    members(bank) {
      return readJson(`${safe(bank)}.members.json`) ?? { bank, updatedAt: null, entities: {}, kinds: {}, memories: {} };
    },
  };
}
