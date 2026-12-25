// The download of a layout: everything the map page draws first, for the whole archive, and nothing else (no memory id, no memory text). A point is named by its index in it, which the
// gate turns back into a memory (`/map/<bank>/points/<index>`), so a kept state is in the order of its download.
// Beside it, the links of the same layout, fetched once the map is drawn: "VMLK", the points (u32), the links per point (u32), then `NEIGHBOURS` numbers per point, closest first, each
// 0 for none, else the neighbour's index as its distance from the point's own (zigzag, so near ones are small) in a base-128 varint. 77,000 points are about 800 kB gzipped.
//
// Bytes: "VMAP", the header's length (u32, little endian), the header (JSON, padded with spaces to an even length), then per point, each column whole: x and y (u16, each a
// difference from the point before, modulo 65536, which compresses well since points are in the order of their disc and then along a space filling curve), day (u16, days since
// 1970), disc (u16) and type (u8, `TYPES` of database.mjs).
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { NEIGHBOURS } from "./layout.mjs";

const MAGIC = "VMAP";
const SIDE = 65535;

/** The version of a download, from its bytes: its ETag, and what a point is named against. */
export const versionOf = (payload) => createHash("sha256").update(payload).digest("hex").slice(0, 16);

/** The bits of a u16, spread to every other one. */
function spread(v) {
  let x = v;
  x = (x | (x << 8)) & 0x00ff00ff;
  x = (x | (x << 4)) & 0x0f0f0f0f;
  x = (x | (x << 2)) & 0x33333333;
  return (x | (x << 1)) & 0x55555555;
}

/** The state with its points in the order of `order` (old indices), neighbours renamed. */
function reorder(state, order) {
  const to = new Int32Array(order.length);
  order.forEach((old, i) => (to[old] = i));
  const next = { ...state, neighbours: new Array(order.length * NEIGHBOURS) };
  for (const column of ["ids", "cell", "x", "y", "type", "day"]) next[column] = order.map((old) => state[column][old]);
  order.forEach((old, i) => {
    for (let e = 0; e < NEIGHBOURS; e += 1) {
      const j = state.neighbours[old * NEIGHBOURS + e];
      next.neighbours[i * NEIGHBOURS + e] = j < 0 ? -1 : to[j];
    }
  });
  return next;
}

/** The links of a state in the download's order, gzipped (the second file above). */
function encodeLinks(neighbours) {
  const points = neighbours.length / NEIGHBOURS;
  // A distance takes at most five bytes.
  const body = Buffer.allocUnsafe(12 + neighbours.length * 5);
  body.write("VMLK", 0, "latin1");
  body.writeUInt32LE(points, 4);
  body.writeUInt32LE(NEIGHBOURS, 8);
  let at = 12;
  for (let slot = 0; slot < neighbours.length; slot += 1) {
    const to = neighbours[slot];
    const distance = to - Math.floor(slot / NEIGHBOURS);
    let value = to < 0 ? 0 : distance >= 0 ? distance * 2 : -distance * 2 - 1;
    while (value >= 128) {
      body[at] = (value & 127) | 128;
      at += 1;
      value >>>= 7;
    }
    body[at] = value;
    at += 1;
  }
  return gzipSync(body.subarray(0, at), { level: 9 });
}

/**
 * The download of a kept state and its links, gzipped, the state in the download's order with its `version`, and that version.
 *
 * @param {object} state - a state of `map.mjs`.
 * @param {{ themes: { id: string, name: string }[], links: { a: string, b: string, weight: number }[] }} catalogue - the archive's themes (`createThemeStore().catalogue`).
 */
export function encodeMap(state, catalogue) {
  const n = state.ids.length;
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (let i = 0; i < n; i += 1) {
    left = Math.min(left, state.x[i]);
    right = Math.max(right, state.x[i]);
    top = Math.min(top, state.y[i]);
    bottom = Math.max(bottom, state.y[i]);
  }
  if (n === 0) left = right = top = bottom = 0;
  const span = Math.max(right - left, bottom - top, 1);
  const unit = SIDE / span;
  const qx = state.x.map((x) => Math.round((x - left) * unit));
  const qy = state.y.map((y) => Math.round((y - top) * unit));
  const along = qx.map((x, i) => (spread(x) | (spread(qy[i]) << 1)) >>> 0);
  const order = state.ids.map((_, i) => i).sort((a, b) => state.cell[a] - state.cell[b] || along[a] - along[b] || a - b);
  const sorted = reorder(state, order);

  const projects = Object.keys(state.projects);
  const projectAt = new Map(projects.map((name, i) => [name, i]));
  const counts = new Array(state.cells.length).fill(0);
  for (const cell of state.cell) counts[cell] += 1;
  const names = new Map(catalogue.themes.map((t) => [t.id, t.name]));
  const themes = [];
  const themeAt = new Map();
  const cells = state.cells.map(([project, theme, x, y, r], i) => {
    let at = -1;
    if (theme !== "") {
      at = themeAt.get(theme) ?? -1;
      if (at < 0) {
        at = themes.push({ id: theme, name: names.get(theme) ?? "" }) - 1;
        themeAt.set(theme, at);
      }
    }
    const home = state.projects[project];
    return [projectAt.get(project), at, Math.round((home.x + x - left) * unit), Math.round((home.y + y - top) * unit), Math.round(r * unit), counts[i]];
  });
  const ofProject = new Array(projects.length).fill(0);
  cells.forEach(([project, , , , , count]) => (ofProject[project] += count));
  const header = {
    format: 1,
    points: n,
    projects: projects.map((name, i) => {
      const { x, y, r } = state.projects[name];
      return { name, x: Math.round((x - left) * unit), y: Math.round((y - top) * unit), r: Math.round(r * unit), count: ofProject[i] };
    }),
    themes,
    cells,
    links: catalogue.links.flatMap(({ a, b, weight }) => (themeAt.has(a) && themeAt.has(b) ? [[themeAt.get(a), themeAt.get(b), weight]] : [])),
  };
  let text = JSON.stringify(header);
  // The columns start on an even byte.
  if (Buffer.byteLength(text) % 2) text += " ";
  const head = Buffer.from(text);
  const body = Buffer.alloc(8 + head.length + n * 9);
  body.write(MAGIC, 0, "latin1");
  body.writeUInt32LE(head.length, 4);
  head.copy(body, 8);
  let at = 8 + head.length;
  for (const column of [order.map((i) => qx[i]), order.map((i) => qy[i])]) {
    let before = 0;
    for (const value of column) {
      at = body.writeUInt16LE((value - before) & SIDE, at);
      before = value;
    }
  }
  for (const value of sorted.day) at = body.writeUInt16LE(value, at);
  for (const value of sorted.cell) at = body.writeUInt16LE(value, at);
  for (const value of sorted.type) at = body.writeUInt8(value, at);
  const payload = gzipSync(body, { level: 9 });
  const version = versionOf(payload);
  return { payload, links: encodeLinks(sorted.neighbours), version, state: { ...sorted, version } };
}
