import assert from "node:assert/strict";
import { test } from "node:test";
import { NEIGHBOURS, computeLayout, parts } from "./layout.mjs";

const DIM = 16;

/**
 * An invented archive: `groups` of `[project, theme, how many]`. Inside a theme the memories fall in two subjects, each near its own direction, so that "what means the same"
 * has an answer: memory `i` of a theme is of subject `i % 2`.
 */
function archive(groups) {
  let seed = 1;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647) - 0.5;
  const points = [];
  const vectors = [];
  groups.forEach(([project, theme, n], g) => {
    for (let i = 0; i < n; i += 1) {
      points.push({ id: `m-${g}-${i}`, project, theme, subject: `${g}-${i % 2}` });
      const axis = (g * 2 + (i % 2)) % DIM;
      vectors.push(...Array.from({ length: DIM }, (_, d) => (d === axis ? 1 : 0) + random() * 0.3));
    }
  });
  return { points, vectors: Float32Array.from(vectors), dim: DIM };
}

const GROUPS = [["homebase", "garden", 120], ["homebase", "kitchen", 80], ["homebase", "", 10], ["acme", "invoices", 90], ["", "garden", 6]];

const nearestOnMap = (layout, i, n) =>
  [...layout.x.keys()].filter((j) => j !== i).sort((a, b) => Math.hypot(layout.x[a] - layout.x[i], layout.y[a] - layout.y[i]) - Math.hypot(layout.x[b] - layout.x[i], layout.y[b] - layout.y[i])).slice(0, n);

const share = (values) => values.reduce((a, b) => a + b, 0) / values.length;

test("projects and themes are areas of the map, and inside a theme what means the same is together", () => {
  const { points, vectors, dim } = archive(GROUPS);
  const layout = computeLayout({ points, vectors, dim });
  const sameTheme = points.map((p, i) => share(nearestOnMap(layout, i, 5).map((j) => Number(points[j].project === p.project && points[j].theme === p.theme))));
  assert.ok(share(sameTheme) > 0.9, `neighbours on the map share the area: ${share(sameTheme)}`);
  const themed = points.map((p, i) => [p, i]).filter(([p]) => p.theme === "garden" && p.project === "homebase");
  const sameSubject = themed.map(([p, i]) => share(nearestOnMap(layout, i, 5).map((j) => Number(points[j].subject === p.subject))));
  assert.ok(share(sameSubject) > 0.85, `neighbours on the map share the subject: ${share(sameSubject)}`);
});

test("a memory's neighbours are memories of its theme that mean the same, across projects", () => {
  const { points, vectors, dim } = archive(GROUPS);
  const layout = computeLayout({ points, vectors, dim });
  for (const [i, point] of points.entries()) {
    const near = [...layout.neighbours.slice(i * NEIGHBOURS, (i + 1) * NEIGHBOURS)].filter((j) => j >= 0);
    assert.ok(near.length > 0 && !near.includes(i));
    for (const j of near) assert.equal(points[j].theme, point.theme);
  }
});

test("the same archive draws the same picture, and a run from the last one barely moves what stayed", () => {
  const { points, vectors, dim } = archive(GROUPS);
  const first = computeLayout({ points, vectors: vectors.slice(), dim });
  assert.deepEqual(computeLayout({ points, vectors: vectors.slice(), dim }).x, first.x);

  // The same archive less a few memories, plus one new theme: a sixth more in one of three clouds, so that cloud grows and the others make room.
  const later = archive([...GROUPS, ["acme", "trips", 12]]);
  const keep = later.points.map((_, i) => i).filter((i) => i % 97 !== 5);
  const kept = keep.map((i) => later.points[i]);
  const keptVectors = Float32Array.from(keep.flatMap((i) => [...later.vectors.subarray(i * DIM, (i + 1) * DIM)]));
  const keys = points.map((p) => `${p.project}\u0000${p.theme}`);
  const second = computeLayout({
    points: kept,
    vectors: keptVectors,
    dim,
    previous: { positions: new Map(points.map((p, i) => [p.id, [first.x[i], first.y[i], keys[i]]])), cells: first.cells, projects: first.projects },
  });
  const at = new Map(points.map((p, i) => [p.id, i]));
  const span = Math.max(...first.x) - Math.min(...first.x);
  const moved = kept.flatMap((p, k) => (at.has(p.id) ? [Math.hypot(second.x[k] - first.x[at.get(p.id)], second.y[k] - first.y[at.get(p.id)]) / span] : []));
  moved.sort((a, b) => a - b);
  assert.ok(moved[Math.floor(moved.length * 0.9)] < 0.1, `90th percentile moved ${moved[Math.floor(moved.length * 0.9)]} of the map`);
});

test("a group too large to compare pair by pair is cut in parts of what means alike", () => {
  const { points, vectors, dim } = archive([["homebase", "", 400]]);
  let seed = 3;
  const cut = parts([...points.keys()], vectors, dim, () => ((seed = (seed * 48271) % 2147483647) / 2147483647), 100);
  assert.ok(cut.length === 4 && cut.every((p) => p.length === 100));
  assert.deepEqual(cut.flat().sort((a, b) => a - b), [...points.keys()]);
});
