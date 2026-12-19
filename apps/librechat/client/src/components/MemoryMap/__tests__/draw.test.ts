import { drawScene, linkWidth } from '../draw';
import type { DrawState, Palette } from '../draw';
import { KIND_POLYGONS, traceKind } from '../shapes';
import { entitiesScene, themesScene } from '../scene';
import type { Scene, SceneNode, SceneText } from '../scene';
import { ENTITY_KINDS } from '../types';
import type { EntityKind, ThemesAnswer } from '../types';

const palette: Palette = {
  series: Array.from({ length: 8 }, () => '10 20 30'),
  grey: '150 150 150',
  text: '0 0 0',
  textSecondary: '60 60 60',
  surface: '255 255 255',
  ground: '247 247 247',
  line: '90 90 90',
  font: 'Inter',
};
const state: DrawState = { hover: null, focus: null, selected: null, alpha: 1 };
const text: SceneText = {
  noTheme: 'None',
  otherTheme: 'Other',
  themeDetail: () => '',
  themeSub: () => '',
  kindName: (kind) => kind,
  entityDetail: () => '',
  memoryDetail: () => '',
};

type Call = { name: string; args: unknown[] };

/** A canvas context that only writes down what it is asked to do, in order. */
function recorder() {
  const calls: Call[] = [];
  const ctx = new Proxy(
    {},
    {
      get: (_, name: string) => {
        if (name === 'measureText') return (value: string) => ({ width: value.length * 6 });
        return (...args: unknown[]) => {
          calls.push({ name, args });
        };
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

const view = (width = 1200, height = 700) => ({
  width,
  height,
  camera: { x: width / 2, y: height / 2, k: 1 },
});

const node = (over: Partial<SceneNode>): SceneNode => ({
  key: 'entity:a',
  id: 'a',
  kind: 'entity',
  x: 0,
  y: 0,
  r: 20,
  label: 'A',
  detail: '',
  colour: 0,
  weight: 1,
  entityKind: 'person',
  ...over,
});

const oneNode = (n: SceneNode): Scene => ({
  level: 'entities',
  nodes: [n],
  edges: [],
  bounds: { minX: -50, minY: -50, maxX: 50, maxY: 50 },
});

/** The outline a kind is traced with, as the calls that make it. */
function outline(kind: EntityKind) {
  const { ctx, calls } = recorder();
  traceKind(ctx, kind, 100, 100, 10);
  return calls;
}

describe('the shape of each kind', () => {
  it('is a different outline for each of the five kinds, so a kind is told without its colour', () => {
    const signatures = ENTITY_KINDS.map((kind) =>
      JSON.stringify(outline(kind).map((call) => [call.name, ...call.args])),
    );

    expect(new Set(signatures).size).toBe(5);
  });

  it('is a circle for a person and a closed polygon of the right corners for the others', () => {
    expect(outline('person').map((c) => c.name)).toEqual(['arc']);
    const corners = (kind: EntityKind) =>
      outline(kind).filter((c) => c.name === 'moveTo' || c.name === 'lineTo').length;
    expect(corners('organisation')).toBe(4);
    expect(corners('place')).toBe(4);
    expect(corners('project')).toBe(3);
    expect(corners('other')).toBe(6);
    expect(outline('project').at(-1)?.name).toBe('closePath');
  });

  it('scales the outline with the radius and centres it on the node', () => {
    const { ctx, calls } = recorder();
    traceKind(ctx, 'organisation', 50, 70, 20);
    const xs = calls.filter((c) => c.name !== 'closePath').map((c) => c.args[0] as number);
    const ys = calls.filter((c) => c.name !== 'closePath').map((c) => c.args[1] as number);

    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(50);
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(70);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(2 * 0.88 * 20);
  });

  it('keeps every polygon about as big as the circle it stands beside', () => {
    for (const points of Object.values(KIND_POLYGONS)) {
      const reach = Math.max(...points.map(([x, y]) => Math.hypot(x, y)));
      expect(reach).toBeGreaterThan(1);
      expect(reach).toBeLessThan(1.35);
    }
  });

  it('is what drawScene paints an entity with: the outline of its kind, once', () => {
    for (const kind of ENTITY_KINDS) {
      const { ctx, calls } = recorder();
      drawScene(ctx, oneNode(node({ entityKind: kind })), view(), state, palette, [0]);
      const painted = calls.slice(
        calls.findIndex((c) => c.name === 'beginPath'),
        calls.findIndex((c) => c.name === 'fill'),
      );
      expect(painted.map((c) => c.name)).toEqual([
        'beginPath',
        ...outline(kind).map((c) => c.name),
      ]);
    }
  });

  it('is the middle of a memory level in the shape of what the entity is', () => {
    const { ctx, calls } = recorder();
    const centre = node({ kind: 'centre', entityKind: 'place', key: 'entity:c' });
    drawScene(ctx, { ...oneNode(centre), level: 'memories' }, view(), state, palette, [0]);

    expect(calls.filter((c) => c.name === 'lineTo')).toHaveLength(3);
    expect(calls.some((c) => c.name === 'arc')).toBe(false);
  });
});

describe('the links between islands', () => {
  const island = (id: string, x: number, r: number): SceneNode => ({
    key: `theme:${id}`,
    id,
    kind: 'theme',
    x,
    y: 0,
    r,
    label: id,
    detail: '',
    colour: 0,
    weight: r,
  });
  const scene: Scene = {
    level: 'themes',
    nodes: [island('a', -300, 80), island('b', 300, 120)],
    edges: [{ a: 0, b: 1, weight: 12 }],
    bounds: { minX: -400, minY: -150, maxX: 450, maxY: 150 },
  };

  it('runs from rim to rim and is drawn before either island, so it is under them', () => {
    const { ctx, calls } = recorder();
    drawScene(ctx, scene, view(), state, palette, [0, 1]);

    const firstFill = calls.findIndex((c) => c.name === 'fill');
    expect(calls.filter((c) => c.name === 'fill')).toHaveLength(4);
    const stroke = calls.findIndex((c) => c.name === 'stroke');
    expect(stroke).toBeGreaterThanOrEqual(0);
    expect(stroke).toBeLessThan(firstFill);
    const from = calls.find((c) => c.name === 'moveTo');
    const to = calls.find((c) => c.name === 'lineTo');
    // The camera puts the world's origin at the middle of the view: island a is centred on x = 300, with a radius of 80.
    expect(from?.args).toEqual([300 + 80, 350]);
    expect(to?.args).toEqual([900 - 120, 350]);
  });

  it('is not drawn when the view holds neither end and the line does not cross it', () => {
    const { ctx, calls } = recorder();
    drawScene(
      ctx,
      scene,
      { width: 300, height: 200, camera: { x: -5000, y: -5000, k: 1 } },
      state,
      palette,
      [0, 1],
    );

    expect(calls.some((c) => c.name === 'stroke')).toBe(false);
  });

  it('is drawn when the view holds neither end but the line crosses it', () => {
    const { ctx, calls } = recorder();
    drawScene(
      ctx,
      scene,
      { width: 100, height: 100, camera: { x: 450, y: 50, k: 1 } },
      state,
      palette,
      [0, 1],
    );

    expect(calls.some((c) => c.name === 'stroke')).toBe(true);
  });

  it('is thicker the more is shared, on a log scale, and never wider than a line', () => {
    const widths = [1, 2, 6, 24, 100, 5000].map((weight) => linkWidth('themes', weight));

    expect(widths.every((w, i) => i === 0 || w > widths[i - 1] || w === 8)).toBe(true);
    expect(widths[0]).toBeGreaterThan(1);
    expect(Math.max(...widths)).toBe(8);
    expect(widths[4] / widths[1]).toBeLessThan(3);
    expect(linkWidth('memories', 50)).toBe(1);
    expect(linkWidth('entities', 1_000_000)).toBe(5);
  });
});

describe('the frame budget at the default sizes', () => {
  const kinds = ENTITY_KINDS;
  const sixty = entitiesScene(
    {
      theme: { id: 'th-1', name: 'Seaview', memories: 5000 },
      total: 60,
      nodes: Array.from({ length: 60 }, (_, i) => ({
        id: `e${i}`,
        name: `Entity number ${i}`,
        kind: kinds[i % kinds.length],
        mentions: 500 - i * 5,
        firstSeen: null,
        lastSeen: null,
      })),
      edges: Array.from({ length: 200 }, (_, i) => ({
        a: `e${(i * 5) % 60}`,
        b: `e${(i * 11 + 3) % 60}`,
        weight: 2 + (i % 40),
      })).filter((l) => l.a !== l.b),
    },
    0,
    text,
  );
  const answer: ThemesAnswer = {
    updatedAt: null,
    themes: Array.from({ length: 40 }, (_, i) => ({
      id: `th-${i}`,
      name: `Theme ${i}`,
      aliases: [],
      entities: 10,
      memories: 2000 - i * 40,
      firstSeen: null,
      lastSeen: null,
      top: [],
    })),
    links: Array.from({ length: 300 }, (_, i) => ({
      a: `th-${(i * 3) % 40}`,
      b: `th-${(i * 7 + 1) % 40}`,
      weight: 2 + (i % 30),
    })),
    totalThemes: 40,
    memories: 50000,
    unthemed: null,
    hubs: [],
  };
  const islands = themesScene(answer, text);

  it('opens a theme on 60 things, each outline traced once and each link stroked once', () => {
    expect(sixty.nodes).toHaveLength(60);
    const { ctx, calls } = recorder();
    drawScene(
      ctx,
      sixty,
      view(),
      state,
      palette,
      sixty.nodes.map((_, i) => i),
    );

    const paths = calls.filter((c) => c.name === 'beginPath').length;
    const strokes = calls.filter((c) => c.name === 'stroke').length;
    expect(paths).toBeLessThanOrEqual(sixty.nodes.length + sixty.edges.length);
    expect(strokes).toBeLessThanOrEqual(2 * paths);
  });

  it('draws the themes with their links without a path per pair of islands', () => {
    const { ctx, calls } = recorder();
    drawScene(
      ctx,
      islands,
      view(),
      state,
      palette,
      islands.nodes.map((_, i) => i),
    );

    expect(islands.edges.length).toBeGreaterThan(0);
    const strokesOfLinks = calls.filter((c) => c.name === 'moveTo').length;
    expect(strokesOfLinks).toBeLessThanOrEqual(islands.edges.length);
  });

  it('costs a frame well under the 16 ms a screen gives it, on either level', () => {
    for (const scene of [sixty, islands]) {
      const { ctx } = recorder();
      const order = scene.nodes.map((_, i) => i);
      drawScene(ctx, scene, view(), state, palette, order);
      const started = performance.now();
      for (let frame = 0; frame < 30; frame += 1)
        drawScene(ctx, scene, view(), state, palette, order);
      expect((performance.now() - started) / 30).toBeLessThan(8);
    }
  });
});
