// The kept layout of each archive (`<dir>/<bank>.layout.json`) and what brings it up to date: a whole run after each memory cleanup (its themes changed), and in between only what
// came and went, each new memory put among its nearest neighbours. A run starts from the last one, so the picture stays where a person left it.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NEIGHBOURS, computeLayout } from "./layout.mjs";
import { encodeMap, versionOf } from "./payload.mjs";

/** Above this many new memories at once, a whole run is cheaper than asking the index for each. */
const PLACE_MAX = 2000;
/** A whole run also when what came and went since the last one passes this share of the archive (an archive no cleanup gives themes to). */
const DRIFT = 0.2;
const DRIFT_MIN = 500;
const SUFFIX = ".layout.json";
const DOWNLOAD = ".map.gz";
const LINKS = ".links.gz";

const safe = (bank) => encodeURIComponent(bank);

/** A small offset that is the same for the same memory. */
function jitter(id) {
  const bytes = createHash("sha256").update(id).digest();
  const angle = (bytes[0] / 256) * Math.PI * 2;
  const distance = 1 + (bytes[1] / 256) * 2;
  return [Math.cos(angle) * distance, Math.sin(angle) * distance];
}

/** The layout files of the archives under `dir`: per bank the state (`.layout.json`), its download (`.map.gz`) and the download's links (`.links.gz`, `payload.mjs`). No file holds a memory's text. */
export function createMapStore(dir) {
  const file = (bank, suffix = SUFFIX) => join(dir, `${safe(bank)}${suffix}`);
  const put = (path, data) => {
    writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  };
  /** bank -> the state last parsed for `point`, so that a tap does not parse the whole archive again. */
  const parsed = new Map();
  const read = (bank) => {
    try {
      const state = JSON.parse(readFileSync(file(bank), "utf8"));
      return state.format === 1 ? state : null;
    } catch {
      return null;
    }
  };
  /** The kept state, parsed once per write, with an index of its ids made when first asked for. */
  const current = (bank) => {
    let at = 0;
    try {
      at = statSync(file(bank)).mtimeMs;
    } catch {
      return null;
    }
    let kept = parsed.get(bank);
    if (kept?.at !== at) parsed.set(bank, (kept = { at, state: read(bank), index: null }));
    return kept.state ? kept : null;
  };
  return {
    dir,
    read,
    write(bank, state, payload, links) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      put(file(bank, LINKS), links);
      put(file(bank, DOWNLOAD), payload);
      put(file(bank), JSON.stringify(state));
    },
    /** The links of the download `version`, or `"stale"` when the layout has moved on, null when there are none. */
    links(bank, version) {
      const state = current(bank)?.state;
      if (!state) return null;
      if (state.version !== version) return "stale";
      try {
        return readFileSync(file(bank, LINKS));
      } catch {
        return null;
      }
    },
    /** The download of a bank, or null when it has none. */
    download(bank) {
      try {
        return readFileSync(file(bank, DOWNLOAD));
      } catch {
        return null;
      }
    },
    /** The memory at `index` of the download `version`, and its neighbours; `"stale"` when the layout has moved on, null when there is none. */
    point(bank, version, index) {
      const state = current(bank)?.state;
      if (!state) return null;
      if (state.version !== version) return "stale";
      if (index >= state.ids.length) return null;
      const near = state.neighbours.slice(index * NEIGHBOURS, (index + 1) * NEIGHBOURS).filter((j) => j >= 0);
      return { id: state.ids[index], neighbours: near.map((j) => ({ index: j, id: state.ids[j] })) };
    },
    /** The memories at `indices` of the download `version` (those there are), or `"stale"`, or null. */
    points(bank, version, indices) {
      const state = current(bank)?.state;
      if (!state) return null;
      if (state.version !== version) return "stale";
      return { points: indices.filter((i) => i < state.ids.length).map((index) => ({ index, id: state.ids[index] })) };
    },
    /** Where the memories of `ids` are in the current download: `{ version, points: [{ id, index }] }` (those it holds), or null. */
    locate(bank, ids) {
      const kept = current(bank);
      if (!kept) return null;
      kept.index ??= new Map(kept.state.ids.map((id, i) => [id, i]));
      return { version: kept.state.version, points: ids.flatMap((id) => (kept.index.has(id) ? [{ id, index: kept.index.get(id) }] : [])) };
    },
    banks() {
      try {
        return readdirSync(dir).filter((n) => n.endsWith(SUFFIX)).map((n) => decodeURIComponent(n.slice(0, -SUFFIX.length)));
      } catch {
        return [];
      }
    },
    remove(bank) {
      rmSync(file(bank), { force: true });
      rmSync(file(bank, DOWNLOAD), { force: true });
      rmSync(file(bank, LINKS), { force: true });
      parsed.delete(bank);
    },
  };
}

const round = (v) => Math.round(v * 100) / 100;

/**
 * A kept state: `ids`, and per point its disc (`cell`, an index of `cells`), position, type and day; `neighbours` holds `NEIGHBOURS` point indices per point (-1 where there are fewer).
 * `cells` are `[project, theme, x, y, r]` (x and y from the project's centre), `projects` `{ name: { x, y, r } }`.
 */
async function wholeRun({ bank, database, members, previous }) {
  const { points, vectors } = await database.all(bank);
  for (const point of points) point.theme = members.memories[point.id] ?? "";
  let start = null;
  if (previous) {
    const keys = previous.cells.map(([project, theme]) => `${project}\u0000${theme}`);
    start = {
      positions: new Map(previous.ids.map((id, i) => [id, [previous.x[i], previous.y[i], keys[previous.cell[i]]]])),
      cells: Object.fromEntries(previous.cells.map(([, , x, y, r], i) => [keys[i], { x, y, r }])),
      projects: previous.projects,
    };
  }
  const layout = computeLayout({ points, vectors, dim: points.length ? vectors.length / points.length : 4, previous: start });
  const keys = Object.keys(layout.cells);
  const index = new Map(keys.map((key, i) => [key, i]));
  return {
    cells: keys.map((key) => {
      const { x, y, r } = layout.cells[key];
      return [...key.split("\u0000"), round(x), round(y), round(r)];
    }),
    projects: layout.projects,
    ids: points.map((p) => p.id),
    cell: points.map((p) => index.get(`${p.project}\u0000${p.theme}`)),
    x: Array.from(layout.x, round),
    y: Array.from(layout.y, round),
    type: points.map((p) => p.type),
    day: points.map((p) => p.day),
    neighbours: Array.from(layout.neighbours),
    changed: 0,
  };
}

/** The last state with `gone` taken out and `added` (rows of the archive) put among their neighbours. */
async function place({ bank, database, members, state, added, gone }) {
  const next = { ...state, cells: [...state.cells], projects: { ...state.projects }, ids: [], cell: [], x: [], y: [], type: [], day: [], neighbours: [] };
  const kept = new Int32Array(state.ids.length).fill(-1);
  const index = new Map();
  state.ids.forEach((id, i) => {
    if (gone.has(id)) return;
    kept[i] = next.ids.length;
    index.set(id, next.ids.length);
    next.ids.push(id);
    for (const column of ["cell", "x", "y", "type", "day"]) next[column].push(state[column][i]);
  });
  state.ids.forEach((id, i) => {
    if (kept[i] < 0) return;
    const near = [];
    for (let e = 0; e < NEIGHBOURS; e += 1) {
      const j = state.neighbours[i * NEIGHBOURS + e];
      if (j >= 0 && kept[j] >= 0) near.push(kept[j]);
    }
    for (let e = 0; e < NEIGHBOURS; e += 1) next.neighbours.push(near[e] ?? -1);
  });

  const cellIndex = new Map(next.cells.map(([project, theme], i) => [`${project}\u0000${theme}`, i]));
  for (const row of await database.rows(bank, added)) {
    const near = (await database.neighbours(bank, row.id)).map((id) => index.get(id)).filter((i) => i !== undefined);
    let theme = members.memories[row.id];
    if (theme === undefined) {
      const votes = new Map();
      for (const i of near.filter((i) => next.cells[next.cell[i]][0] === row.project).slice(0, 5)) {
        const t = next.cells[next.cell[i]][1];
        votes.set(t, (votes.get(t) ?? 0) + 1);
      }
      theme = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    }
    const key = `${row.project}\u0000${theme}`;
    let cell = cellIndex.get(key);
    const beside = near.filter((i) => next.cell[i] === cell);
    const mean = (list, column) => list.reduce((sum, i) => sum + next[column][i], 0) / list.length;
    let at;
    if (beside.length) at = [mean(beside, "x"), mean(beside, "y")];
    else {
      const home = next.projects[row.project];
      if (cell !== undefined) at = [home.x + next.cells[cell][2], home.y + next.cells[cell][3]];
      else if (near.length) at = [mean(near.slice(0, 3), "x"), mean(near.slice(0, 3), "y")];
      else at = home ? [home.x, home.y] : [0, 0];
    }
    if (cell === undefined) {
      const home = (next.projects[row.project] ??= { x: round(at[0]), y: round(at[1]), r: 8 });
      cell = next.cells.push([row.project, theme, round(at[0] - home.x), round(at[1] - home.y), 3]) - 1;
      cellIndex.set(key, cell);
    }
    const [dx, dy] = jitter(row.id);
    index.set(row.id, next.ids.length);
    next.ids.push(row.id);
    next.cell.push(cell);
    next.x.push(round(at[0] + dx));
    next.y.push(round(at[1] + dy));
    next.type.push(row.type);
    next.day.push(row.day);
    for (let e = 0; e < NEIGHBOURS; e += 1) next.neighbours.push(near[e] ?? -1);
  }
  next.changed = state.changed + added.length + gone.size;
  return next;
}

/**
 * Brings the layout of one bank up to date and says what it did: "whole", "placed", "written" (the download only) or "none".
 *
 * @param {object} args
 * @param {string} args.bank
 * @param {ReturnType<typeof import("./database.mjs").createArchiveDatabase>} args.database
 * @param {ReturnType<typeof createMapStore>} args.store
 * @param {Pick<ReturnType<typeof import("../memory-gate/themes.mjs").createThemeStore>, "members"|"catalogue">} args.themes - the cleanup's catalogue.
 */
export async function updateLayout({ bank, database, store, themes, now = Date.now }) {
  const members = themes.members(bank);
  const previous = store.read(bank);
  let next = null;
  let did = "whole";
  if (previous && previous.catalogueAt === members.updatedAt && previous.changed <= Math.max(DRIFT_MIN, previous.ids.length * DRIFT)) {
    const ids = await database.ids(bank);
    const present = new Set(ids);
    const known = new Set(previous.ids);
    const added = ids.filter((id) => !known.has(id));
    const gone = new Set(previous.ids.filter((id) => !present.has(id)));
    if (!added.length && !gone.size) {
      // A state from before there was a download or its links, or a stop between the writes: written again from what is kept.
      const download = store.download(bank);
      if (download && previous.version === versionOf(download) && Buffer.isBuffer(store.links(bank, previous.version))) return "none";
      next = previous;
      did = "written";
    } else if (added.length <= PLACE_MAX) {
      next = await place({ bank, database, members, state: previous, added, gone });
      did = "placed";
    }
  }
  next ??= await wholeRun({ bank, database, members, previous });
  const { state, payload, links } = encodeMap({ ...next, format: 1, bank, catalogueAt: members.updatedAt, updatedAt: new Date(now()).toISOString() }, themes.catalogue(bank));
  store.write(bank, state, payload, links);
  return did;
}

/** How often every bank is looked at, marked or not. */
const SWEEP_MS = 60 * 60_000;
/** For how long after a bank's mark it is looked at again: a retain is stored some time after it is asked. */
const SETTLE_MS = 15 * 60_000;
/** At most one look at a bank in this time, however often it is written to. */
const GAP_MS = 5 * 60_000;

/** What the service remembers between passes. */
export const createWatch = () => ({ sweptAt: null, banks: new Map() });

/** The banks to look at now, each with its stamp: every one once an hour, else only those the gate marked. A bank with no memory left loses its layout. */
async function due({ database, store, marks, watch, at, log }) {
  const forget = (bank) => {
    store.remove(bank);
    watch.banks.delete(bank);
    log({ level: "info", msg: "memory map removed with its archive", bank });
  };
  if (watch.sweptAt === null || at - watch.sweptAt >= SWEEP_MS) {
    const banks = await database.banks();
    const present = new Set(banks.map((b) => b.bank));
    for (const bank of store.banks()) if (!present.has(bank)) forget(bank);
    watch.sweptAt = at;
    return banks;
  }
  const out = [];
  for (const bank of marks.banks()) {
    const last = watch.banks.get(bank);
    if (last && !(marks.at(bank) + SETTLE_MS > last.checkedAt && at - last.checkedAt >= GAP_MS)) continue;
    const stamp = await database.stamp(bank);
    if (stamp !== null) out.push({ bank, stamp });
    else {
      if (store.read(bank)) forget(bank);
      watch.banks.set(bank, { checkedAt: at, key: null });
    }
  }
  return out;
}

/**
 * One pass: the banks that are due (`due`) and whose memories or themes changed since the last look are brought up to date. A bank that fails is logged and tried again later; it does
 * not stop the others. An installation where nothing is written asks the database once an hour.
 */
export async function updateLayouts({ database, store, themes, marks, watch = createWatch(), log = () => {}, now = Date.now }) {
  const at = now();
  for (const { bank, stamp } of await due({ database, store, marks, watch, at, log })) {
    const key = `${stamp}|${themes.changedAt(bank)}`;
    const last = watch.banks.get(bank);
    watch.banks.set(bank, { checkedAt: at, key: last?.key ?? null });
    if (last?.key === key) continue;
    try {
      const started = now();
      const did = await updateLayout({ bank, database, store, themes, now });
      watch.banks.set(bank, { checkedAt: at, key });
      if (did !== "none") log({ level: "info", msg: "memory map updated", bank, did, seconds: Math.round((now() - started) / 1000), peakMemoryMb: Math.round(process.resourceUsage().maxRSS / 1024) });
    } catch (err) {
      log({ level: "warn", msg: "memory map not updated", bank, reason: err.message });
    }
  }
}
