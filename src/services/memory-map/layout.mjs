// The map's layout, with no library: where every memory of an archive sits on one plane. A project is a cloud, each theme inside a project is a disc of that cloud (the big ones at its
// heart, the small ones as dust around them), and inside a disc the memories that mean the same sit together (the nearest neighbours of the vectors pull each other, everything else pushes).
// The same input gives the same picture: every random number comes from a generator seeded by the group it serves, and a run given the positions of the last one starts from them.
// The decision and its numbers are in docs/develop/decisions.md.

/** Nearest neighbours kept per memory, over its theme. */
export const NEIGHBOURS = 8;
/** The most memories compared pair by pair: a larger group (an archive with no themes yet) is cut in two along a direction of its own, over and over, until each part is this small. */
export const COMPARED_MAX = 12_000;
/** A theme in a project with fewer memories than this is dust around the big ones. */
const CORE_MIN = 40;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** A seeded generator in [0, 1) (mulberry32), its seed hashed from a string (FNV-1a). */
function seeded(key) {
  let seed = 2166136261;
  for (let i = 0; i < key.length; i += 1) seed = Math.imul(seed ^ key.charCodeAt(i), 16777619);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Scales every vector of the flat array to length one, so that a dot product is the cosine. */
export function normalise(vectors, dim) {
  for (let at = 0; at < vectors.length; at += dim) {
    let sum = 0;
    for (let d = 0; d < dim; d += 1) sum += vectors[at + d] * vectors[at + d];
    if (sum === 0) continue;
    const scale = 1 / Math.sqrt(sum);
    for (let d = 0; d < dim; d += 1) vectors[at + d] *= scale;
  }
  return vectors;
}

/** Keeps the `k` best (highest score) of what it is offered in `ids`/`scores` at `at`, best first. An empty slot has id -1. */
function offer(ids, scores, at, k, id, score) {
  if (score <= scores[at + k - 1]) return;
  let slot = at + k - 1;
  while (slot > at && scores[slot - 1] < score) {
    scores[slot] = scores[slot - 1];
    ids[slot] = ids[slot - 1];
    slot -= 1;
  }
  scores[slot] = score;
  ids[slot] = id;
}

/** `members` in parts of at most `max` that mean alike: split at the median along the direction between two of them. */
export function parts(members, vectors, dim, random, max = COMPARED_MAX) {
  if (members.length <= max) return [members];
  const a = members[(random() * members.length) | 0];
  const b = members[(random() * members.length) | 0];
  const along = new Map(
    members.map((p) => {
      let sum = 0;
      for (let d = 0; d < dim; d += 1) sum += vectors[p * dim + d] * (vectors[a * dim + d] - vectors[b * dim + d]);
      return [p, sum];
    }),
  );
  const sorted = [...members].sort((i, j) => along.get(i) - along.get(j) || i - j);
  const half = sorted.length >> 1;
  return [sorted.slice(0, half), sorted.slice(half)].flatMap((side) => parts(side, vectors, dim, random, max));
}

/**
 * The exact nearest neighbours inside one theme, twice over: over the whole theme (`all`, what a person walks along) and inside each project of it (`near`, what the layout pulls on).
 * Both hold `NEIGHBOURS` indices of `members` per member, -1 where there are fewer.
 */
function neighboursOf(members, cellOfMember, vectors, dim) {
  const n = members.length;
  const flat = new Float32Array(n * dim);
  members.forEach((point, i) => flat.set(vectors.subarray(point * dim, (point + 1) * dim), i * dim));
  const all = new Int32Array(n * NEIGHBOURS).fill(-1);
  const near = new Int32Array(n * NEIGHBOURS).fill(-1);
  const allScore = new Float32Array(n * NEIGHBOURS).fill(-Infinity);
  const nearScore = new Float32Array(n * NEIGHBOURS).fill(-Infinity);
  const last = NEIGHBOURS - 1;
  for (let i = 0; i < n; i += 1) {
    const a = i * dim;
    for (let j = i + 1; j < n; j += 1) {
      const b = j * dim;
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      let s3 = 0;
      // The embeddings' width is a multiple of four.
      for (let d = 0; d < dim; d += 4) {
        s0 += flat[a + d] * flat[b + d];
        s1 += flat[a + d + 1] * flat[b + d + 1];
        s2 += flat[a + d + 2] * flat[b + d + 2];
        s3 += flat[a + d + 3] * flat[b + d + 3];
      }
      const score = s0 + s1 + s2 + s3;
      if (score > allScore[i * NEIGHBOURS + last]) offer(all, allScore, i * NEIGHBOURS, NEIGHBOURS, j, score);
      if (score > allScore[j * NEIGHBOURS + last]) offer(all, allScore, j * NEIGHBOURS, NEIGHBOURS, i, score);
      if (cellOfMember[i] !== cellOfMember[j]) continue;
      if (score > nearScore[i * NEIGHBOURS + last]) offer(near, nearScore, i * NEIGHBOURS, NEIGHBOURS, j, score);
      if (score > nearScore[j * NEIGHBOURS + last]) offer(near, nearScore, j * NEIGHBOURS, NEIGHBOURS, i, score);
    }
  }
  return { all, near };
}

/** The two main directions of the members' vectors (power iteration), as a flat [x, y] per member scaled to about one. */
function principal(members, vectors, dim, random) {
  const n = members.length;
  const mean = new Float64Array(dim);
  for (const p of members) for (let d = 0; d < dim; d += 1) mean[d] += vectors[p * dim + d] / n;
  const out = new Float64Array(n * 2);
  const axes = [];
  for (let axis = 0; axis < 2; axis += 1) {
    let v = Float64Array.from({ length: dim }, () => random() - 0.5);
    for (let iteration = 0; iteration < 12; iteration += 1) {
      const next = new Float64Array(dim);
      for (const p of members) {
        let dot = 0;
        for (let d = 0; d < dim; d += 1) dot += (vectors[p * dim + d] - mean[d]) * v[d];
        for (let d = 0; d < dim; d += 1) next[d] += (vectors[p * dim + d] - mean[d]) * dot;
      }
      for (const other of axes) {
        let dot = 0;
        for (let d = 0; d < dim; d += 1) dot += next[d] * other[d];
        for (let d = 0; d < dim; d += 1) next[d] -= dot * other[d];
      }
      const length = Math.hypot(...next) || 1;
      v = next.map((x) => x / length);
    }
    axes.push(v);
    members.forEach((p, i) => {
      let dot = 0;
      for (let d = 0; d < dim; d += 1) dot += (vectors[p * dim + d] - mean[d]) * v[d];
      out[i * 2 + axis] = dot;
    });
  }
  let spread = 0;
  for (const x of out) spread = Math.max(spread, Math.abs(x));
  if (spread > 0) for (let i = 0; i < out.length; i += 1) out[i] /= spread;
  return out;
}

/**
 * Neighbours attract, random others repel (the gradient of UMAP's low-dimensional kernel), with a step that shrinks to nothing. Moves `pos` in place.
 * `edges` holds `NEIGHBOURS` indices of `pos` per point.
 */
function settle(pos, edges, { epochs, rate, random }) {
  const n = pos.length / 2;
  const clip = (g) => (g > 4 ? 4 : g < -4 ? -4 : g);
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const alpha = rate * (1 - epoch / epochs);
    for (let i = 0; i < n; i += 1) {
      for (let e = 0; e < NEIGHBOURS; e += 1) {
        const j = edges[i * NEIGHBOURS + e];
        if (j < 0) break;
        let dx = pos[i * 2] - pos[j * 2];
        let dy = pos[i * 2 + 1] - pos[j * 2 + 1];
        const pull = -2 / (1 + dx * dx + dy * dy);
        const gx = clip(pull * dx) * alpha;
        const gy = clip(pull * dy) * alpha;
        pos[i * 2] += gx;
        pos[i * 2 + 1] += gy;
        pos[j * 2] -= gx;
        pos[j * 2 + 1] -= gy;
        for (let s = 0; s < 3; s += 1) {
          const k = (random() * n) | 0;
          if (k === i) continue;
          dx = pos[i * 2] - pos[k * 2];
          dy = pos[i * 2 + 1] - pos[k * 2 + 1];
          const d2 = dx * dx + dy * dy;
          const push = 2 / ((0.01 + d2) * (1 + d2));
          pos[i * 2] += clip(push * dx) * alpha;
          pos[i * 2 + 1] += clip(push * dy) * alpha;
        }
      }
    }
  }
}

/**
 * Circles that do not overlap, each as close to where it started as the others let it be, and, with `gather`, drawn towards the centre. `circles` are `{ x, y, r }`, moved in place.
 */
function pack(circles, { gap, iterations, gather }) {
  const n = circles.length;
  for (let it = 0; it < iterations; it += 1) {
    const pull = gather && it < iterations * 0.75 ? 0.012 : 0;
    for (const c of circles) {
      c.x -= c.x * pull;
      c.y -= c.y * pull;
    }
    for (let i = 0; i < n; i += 1) {
      const a = circles[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = circles[j];
        const need = a.r + b.r + gap;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= need * need) continue;
        const distance = Math.sqrt(d2) || 0.01;
        const push = (need - distance) / distance;
        // The smaller one gives way.
        const share = (b.r * b.r) / (a.r * a.r + b.r * b.r);
        const ux = dx === 0 && dy === 0 ? 0.01 : dx;
        a.x -= ux * push * share;
        a.y -= dy * push * share;
        b.x += ux * push * (1 - share);
        b.y += dy * push * (1 - share);
      }
    }
  }
}

const cellKey = (project, theme) => `${project}\u0000${theme}`;

/** The disc of a theme's memories in one project: positions around (0, 0) with radius `r`. */
function layCell(members, edges, vectors, dim, before, random) {
  const n = members.length;
  const r = 2.3 * Math.sqrt(n) + 1;
  const local = new Float64Array(n * 2);
  if (n === 1) return { r, local };
  const known = before.filter(Boolean).length;
  if (known >= n * 0.5) {
    // Where each was, or between the neighbours that were somewhere; then a short, gentle settle.
    before.forEach((p, i) => {
      if (p) {
        local[i * 2] = p[0] / r;
        local[i * 2 + 1] = p[1] / r;
        return;
      }
      let x = 0;
      let y = 0;
      let count = 0;
      for (let e = 0; e < NEIGHBOURS; e += 1) {
        const j = edges[i * NEIGHBOURS + e];
        if (j >= 0 && before[j]) {
          x += before[j][0];
          y += before[j][1];
          count += 1;
        }
      }
      local[i * 2] = count ? x / count / r : random() * 0.2 - 0.1;
      local[i * 2 + 1] = count ? y / count / r : random() * 0.2 - 0.1;
    });
    if (known === n) return { r, local: local.map((v) => v * r) };
    // In the units the settle works in: the disc spans about ten.
    for (let i = 0; i < local.length; i += 1) local[i] *= 8;
    settle(local, edges, { epochs: 10, rate: 0.05, random });
  } else {
    const start = principal(members, vectors, dim, random);
    for (let i = 0; i < local.length; i += 1) local[i] = start[i] * 8 + (random() - 0.5) * 0.5;
    settle(local, edges, { epochs: n > 2000 ? 120 : 160, rate: 0.6, random });
  }
  // Onto the disc: centred, the 98th percentile at the radius, the stragglers pulled in.
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i += 1) {
    cx += local[i * 2] / n;
    cy += local[i * 2 + 1] / n;
  }
  const far = new Float64Array(n);
  for (let i = 0; i < n; i += 1) far[i] = Math.hypot(local[i * 2] - cx, local[i * 2 + 1] - cy);
  const reach = Float64Array.from(far).sort()[Math.min(n - 1, Math.floor(n * 0.98))] || 1;
  for (let i = 0; i < n; i += 1) {
    const scale = (r / reach) * (far[i] > reach ? (reach + (far[i] - reach) * 0.15) / far[i] : 1);
    local[i * 2] = (local[i * 2] - cx) * scale;
    local[i * 2 + 1] = (local[i * 2 + 1] - cy) * scale;
  }
  return { r, local };
}

/** The cloud of one project: its theme discs packed, big ones at the heart. A disc that had a place keeps it unless another now needs the room. */
function packProject(name, cells, vectors, dim, before) {
  const random = seeded(`project:${name}`);
  const order = [...cells].sort((a, b) => b.members.length - a.members.length || a.key.localeCompare(b.key));
  const fresh = order.filter((c) => !before[c.key]);
  if (fresh.length) {
    // A new disc's direction is its meaning (the main directions of the discs' centroids), its distance its rank.
    const centroids = new Float32Array(order.length * dim);
    order.forEach((c, i) => {
      for (const p of c.members) for (let d = 0; d < dim; d += 1) centroids[i * dim + d] += vectors[p * dim + d] / c.members.length;
    });
    const meaning = principal(order.map((_, i) => i), centroids, dim, random);
    let area = 0;
    order.forEach((c, i) => {
      area += c.r * c.r;
      if (before[c.key]) return;
      const angle = meaning[i * 2] || meaning[i * 2 + 1] ? Math.atan2(meaning[i * 2 + 1], meaning[i * 2]) : i * GOLDEN;
      // In a cloud that already had its shape, a new disc starts close in and is pushed only as far as it must.
      const spread = c.members.length < CORE_MIN && fresh.length === order.length ? 1.25 + random() * 0.5 : 0.8;
      const distance = i === 0 ? 0 : Math.sqrt(area) * spread;
      c.x = Math.cos(angle) * distance;
      c.y = Math.sin(angle) * distance;
    });
  }
  for (const c of order) {
    if (!before[c.key]) continue;
    c.x = before[c.key].x;
    c.y = before[c.key].y;
  }
  const anew = fresh.length === order.length;
  pack(order, { gap: 4, iterations: anew ? 250 : 40, gather: anew });
  return Math.max(...order.map((c) => Math.hypot(c.x, c.y) + c.r));
}

/**
 * The layout of one archive.
 *
 * @param {object} args
 * @param {{ id: string, project: string, theme: string }[]} args.points - `project` and `theme` are "" for none.
 * @param {Float32Array} args.vectors - `dim` numbers per point, in the order of `points`; scaled to length one here.
 * @param {number} args.dim - a multiple of four.
 * @param {null|{ positions: Map<string, [number, number, string]>, cells: Record<string, {x:number,y:number,r:number}>, projects: Record<string, {x:number,y:number,r:number}> }} [args.previous]
 *   the last run's positions in the plane, each with the key of the disc it was in, and its discs (the disc's x and y are relative to its project).
 * @returns {{ x: Float32Array, y: Float32Array, neighbours: Int32Array, cells: object, projects: object }} positions per point, `NEIGHBOURS` point indices per point (-1 where there are fewer),
 *   and the discs and clouds to start the next run from.
 */
export function computeLayout({ points, vectors, dim, previous = null }) {
  normalise(vectors, dim);
  const themes = new Map();
  const cells = new Map();
  points.forEach((point, i) => {
    const key = cellKey(point.project, point.theme);
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { key, project: point.project, theme: point.theme, members: [], local: null, r: 0, x: 0, y: 0 }));
    cell.members.push(i);
    // Memories of no theme are only compared inside their own project.
    const group = point.theme === "" ? `\u0000${point.project}` : point.theme;
    let members = themes.get(group);
    if (!members) themes.set(group, (members = []));
    members.push(i);
  });

  const neighbours = new Int32Array(points.length * NEIGHBOURS).fill(-1);
  const slot = new Int32Array(points.length);
  for (const cell of cells.values()) cell.members.forEach((p, i) => (slot[p] = i));
  const groups = [...themes].flatMap(([group, members]) => parts(members, vectors, dim, seeded(group)));
  for (const members of groups) {
    const { all, near } = neighboursOf(members, members.map((p) => points[p].project), vectors, dim);
    members.forEach((p, i) => {
      for (let e = 0; e < NEIGHBOURS; e += 1) {
        const j = all[i * NEIGHBOURS + e];
        if (j >= 0) neighbours[p * NEIGHBOURS + e] = members[j];
        const k = near[i * NEIGHBOURS + e];
        const cell = cells.get(cellKey(points[p].project, points[p].theme));
        cell.edges ??= new Int32Array(cell.members.length * NEIGHBOURS).fill(-1);
        if (k >= 0) cell.edges[slot[p] * NEIGHBOURS + e] = slot[members[k]];
      }
    });
  }

  for (const cell of cells.values()) {
    const old = previous?.cells[cell.key];
    const home = old && previous.projects[cell.project];
    const before = cell.members.map((p) => {
      const at = home && previous.positions.get(points[p].id);
      return at?.[2] === cell.key ? [at[0] - home.x - old.x, at[1] - home.y - old.y] : null;
    });
    const laid = layCell(cell.members, cell.edges, vectors, dim, before, seeded(cell.key));
    cell.r = laid.r;
    cell.local = laid.local;
    cell.edges = null;
  }

  const projects = new Map();
  for (const cell of cells.values()) {
    let project = projects.get(cell.project);
    if (!project) projects.set(cell.project, (project = { name: cell.project, cells: [], count: 0, x: 0, y: 0, r: 0 }));
    project.cells.push(cell);
    project.count += cell.members.length;
  }
  for (const project of projects.values()) project.r = packProject(project.name, project.cells, vectors, dim, previous?.cells ?? {}) + 8;
  const clouds = [...projects.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  let area = 0;
  clouds.forEach((c, i) => {
    area += c.r * c.r;
    const old = previous?.projects[c.name];
    // Sunflower for a new cloud, wider than high as a screen is.
    const distance = i === 0 ? 0 : Math.sqrt(area);
    c.x = old ? old.x : Math.cos(i * GOLDEN) * distance * 1.3;
    c.y = old ? old.y : Math.sin(i * GOLDEN) * distance;
  });
  pack(clouds, { gap: 24, iterations: previous ? 40 : 400, gather: !previous });

  const x = new Float32Array(points.length);
  const y = new Float32Array(points.length);
  const out = { cells: {}, projects: {} };
  for (const c of clouds) {
    out.projects[c.name] = { x: c.x, y: c.y, r: c.r };
    for (const cell of c.cells) {
      out.cells[cell.key] = { x: cell.x, y: cell.y, r: cell.r };
      cell.members.forEach((p, i) => {
        x[p] = c.x + cell.x + cell.local[i * 2];
        y[p] = c.y + cell.y + cell.local[i * 2 + 1];
      });
    }
  }
  return { x, y, neighbours, ...out };
}
