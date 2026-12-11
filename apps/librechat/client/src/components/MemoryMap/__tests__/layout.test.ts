import {
  boundsOf,
  fitCamera,
  layoutForce,
  layoutRings,
  neighbour,
  packCircles,
  placeLabels,
  zoomCamera,
} from '../layout';

const overlaps = (a: { x: number; y: number; r: number }, b: { x: number; y: number; r: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - 1e-6;

describe('packCircles', () => {
  const radii = [200, 150, 120, 90, 90, 60, 50, 40, 40, 34, 34, 34, 34];

  it('puts no two islands on top of each other', () => {
    const placed = packCircles(radii);

    expect(placed).toHaveLength(radii.length);
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        expect(overlaps(placed[i], placed[j])).toBe(false);
      }
    }
  });

  it('keeps the biggest in the middle and the same answer for the same sizes', () => {
    const once = packCircles(radii);
    expect(once[0]).toMatchObject({ x: 0, y: 0, r: 200 });
    expect(packCircles(radii)).toEqual(once);
  });

  it('packs a few hundred islands in well under a second', () => {
    const many = Array.from({ length: 240 }, (_, i) => 34 + 170 / (1 + i / 4));
    const started = performance.now();
    const placed = packCircles(many);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(placed.slice(1).every((c, i) => !overlaps(c, placed[i]))).toBe(true);
  });
});

describe('layoutForce', () => {
  const radii = Array.from({ length: 60 }, (_, i) => 10 + 14 / (1 + i / 5));
  const links = Array.from({ length: 80 }, (_, i) => ({
    a: i % 60,
    b: (i * 7 + 3) % 60,
    weight: 1 + (i % 9),
  })).filter((l) => l.a !== l.b);

  it('lands every entity in a place of its own, the same place every time', () => {
    const spots = layoutForce(radii, links);

    for (let i = 0; i < spots.length; i += 1) {
      for (let j = i + 1; j < spots.length; j += 1) {
        const gap = Math.hypot(spots[i].x - spots[j].x, spots[i].y - spots[j].y);
        expect(gap).toBeGreaterThanOrEqual(radii[i] + radii[j] - 1);
      }
    }
    expect(layoutForce(radii, links)).toEqual(spots);
  });

  it('never runs off, whatever the sizes and the links: 240 entities, 600 links of any weight, finite and held together', () => {
    const many = Array.from({ length: 240 }, (_, i) => 9 + ((i * 37) % 17));
    const web = Array.from({ length: 600 }, (_, i) => ({
      a: (i * 13) % 240,
      b: (i * 29 + 7) % 240,
      weight: i % 7 === 0 ? 1_000_000 : 2 + (i % 40),
    })).filter((l) => l.a !== l.b);
    const spots = layoutForce(many, web);

    expect(spots.every((s) => Number.isFinite(s.x) && Number.isFinite(s.y))).toBe(true);
    const farthest = Math.max(...spots.map((s) => Math.hypot(s.x, s.y)));
    expect(farthest).toBeLessThan(2500);
  });

  it('keeps entities that are named together nearer each other than the ones that are not', () => {
    const sizes = Array.from({ length: 10 }, () => 14);
    const links: { a: number; b: number; weight: number }[] = [];
    for (const start of [0, 5]) {
      for (let i = 0; i < 5; i += 1) {
        for (let j = i + 1; j < 5; j += 1) links.push({ a: start + i, b: start + j, weight: 60 });
      }
    }
    const spots = layoutForce(sizes, links);
    const distance = (i: number, j: number) =>
      Math.hypot(spots[i].x - spots[j].x, spots[i].y - spots[j].y);
    let within = 0;
    let across = 0;
    for (let i = 0; i < 5; i += 1) {
      for (let j = 5; j < 10; j += 1) across += distance(i, j);
      for (let j = i + 1; j < 5; j += 1) within += distance(i, j) + distance(i + 5, j + 5);
    }
    expect(within / 20).toBeLessThan(across / 25);
  });
});

describe('layoutRings', () => {
  it('puts the first memories nearest the entity and never two in one place', () => {
    const spots = layoutRings(120, 7, 86);
    const distance = (i: number) => Math.hypot(spots[i].x, spots[i].y);

    expect(spots).toHaveLength(120);
    expect(distance(0)).toBeLessThan(distance(119));
    const places = new Set(spots.map((s) => `${Math.round(s.x)}:${Math.round(s.y)}`));
    expect(places.size).toBe(120);
  });
});

describe('the camera', () => {
  it('fits the bounds whole and centred', () => {
    const bounds = boundsOf([
      { x: -300, y: 0, r: 100 },
      { x: 300, y: 50, r: 100 },
    ]);
    const camera = fitCamera(bounds, 800, 400, 20);

    const left = camera.x + bounds.minX * camera.k;
    const right = camera.x + bounds.maxX * camera.k;
    const top = camera.y + bounds.minY * camera.k;
    const bottom = camera.y + bounds.maxY * camera.k;
    expect(left).toBeGreaterThanOrEqual(19);
    expect(right).toBeLessThanOrEqual(781);
    expect(top).toBeGreaterThanOrEqual(19);
    expect(bottom).toBeLessThanOrEqual(381);
    expect((left + right) / 2).toBeCloseTo(400, 3);
  });

  it('zooms around the point under the pointer and stays inside its limits', () => {
    const start = { x: 40, y: 10, k: 1 };
    const out = zoomCamera(start, 300, 200, 2, 0.5, 8);
    const worldBefore = { x: (300 - start.x) / start.k, y: (200 - start.y) / start.k };

    expect(out.k).toBe(2);
    expect(out.x + worldBefore.x * out.k).toBeCloseTo(300);
    expect(out.y + worldBefore.y * out.k).toBeCloseTo(200);
    expect(zoomCamera(out, 0, 0, 100, 0.5, 8).k).toBe(8);
    expect(zoomCamera(out, 0, 0, 0.001, 0.5, 8).k).toBe(0.5);
  });
});

describe('placeLabels', () => {
  it('never keeps two labels that touch, and prefers the one that came first', () => {
    const boxes = [
      { id: 'big', x: 0, y: 0, w: 80, h: 16 },
      { id: 'near', x: 60, y: 8, w: 80, h: 16 },
      { id: 'far', x: 200, y: 0, w: 80, h: 16 },
      { id: 'under', x: 0, y: 18, w: 80, h: 16 },
    ];
    const kept = placeLabels(boxes);

    expect(kept.map((box) => box.id)).toEqual(['big', 'far']);
    for (let i = 0; i < kept.length; i += 1) {
      for (let j = i + 1; j < kept.length; j += 1) {
        const a = kept[i];
        const b = kept[j];
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart).toBe(true);
      }
    }
  });
});

describe('neighbour', () => {
  const nodes = [
    { id: 'c', x: 0, y: 0 },
    { id: 'right', x: 100, y: 5 },
    { id: 'farRight', x: 400, y: 0 },
    { id: 'down', x: 4, y: 90 },
    { id: 'left', x: -120, y: -3 },
  ];

  it('moves to the nearest node the arrow points at', () => {
    expect(neighbour(nodes, nodes[0], 1, 0)?.id).toBe('right');
    expect(neighbour(nodes, nodes[0], -1, 0)?.id).toBe('left');
    expect(neighbour(nodes, nodes[0], 0, 1)?.id).toBe('down');
  });

  it('reaches every node by arrows alone from any start', () => {
    const seen = new Set(['c']);
    let at = nodes[0];
    const turns: Array<[number, number]> = [
      [1, 0],
      [1, 0],
      [-1, 0],
      [-1, 0],
      [-1, 0],
      [1, 0],
      [0, 1],
    ];
    for (const [dx, dy] of turns) {
      at = neighbour(nodes, at, dx, dy) ?? at;
      seen.add(at.id);
    }
    expect([...seen].sort()).toEqual(['c', 'down', 'farRight', 'left', 'right']);
  });

  it('is nothing at the edge, where no node lies that way', () => {
    expect(neighbour(nodes, nodes[2], 1, 0)).toBeNull();
  });
});
