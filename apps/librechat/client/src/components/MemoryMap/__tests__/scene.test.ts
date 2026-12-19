import {
  ENTITIES_FIRST,
  ENTITIES_MORE,
  GREY,
  MEMORIES_FIRST,
  MEMORIES_MORE,
  colourOfId,
  entitiesScene,
  memoriesScene,
  snippet,
  themesScene,
} from '../scene';
import type { SceneText } from '../scene';
import type { ThemeEntitiesAnswer, ThemesAnswer } from '../types';

const text: SceneText = {
  otherTheme: 'Altro',
  noTheme: 'Senza tema',
  themeDetail: (t) => `${t.memories} ricordi, ${t.entities} persone`,
  themeSub: (n) => `${n} ricordi`,
  entityDetail: (n) => `${n} ricordi`,
  memoryDetail: (when, type) => [type, when].filter(Boolean).join(', '),
};

const theme = (id: string, name: string, memories: number, entities = 10) => ({
  id,
  name,
  aliases: [],
  entities,
  memories,
  firstSeen: null,
  lastSeen: null,
  top: [],
});

describe('themesScene', () => {
  const answer: ThemesAnswer = {
    updatedAt: null,
    themes: [
      theme('th-1', 'Seaview', 14620),
      theme('th-2', 'Vortex', 9870),
      theme('th-3', 'Harbor', 6240),
    ],
    totalThemes: 3,
    memories: 40000,
    unthemed: { memories: 10510, entities: 300 },
    hubs: [],
  };

  it('sizes the islands by how much is remembered, the area following the count', () => {
    const scene = themesScene(answer, text);
    const byId = Object.fromEntries(scene.nodes.map((n) => [n.id, n]));

    expect(scene.level).toBe('themes');
    expect(byId['th-1'].r).toBeGreaterThan(byId['th-2'].r);
    expect(byId['th-2'].r).toBeGreaterThan(byId['th-3'].r);
    expect(byId['th-1'].detail).toBe('14620 ricordi, 10 persone');
  });

  it('shows what no theme took as one grey island', () => {
    const scene = themesScene(answer, text);
    const grey = scene.nodes.find((n) => n.id === 'none');

    expect(grey).toMatchObject({ label: 'Senza tema', colour: GREY });
    expect(scene.nodes.filter((n) => n.colour === GREY)).toHaveLength(1);
  });

  it('never names an island "placeholder": the bank\'s catch-all theme reads as Altro', () => {
    const scene = themesScene(
      { ...answer, themes: [...answer.themes, theme('th-p', 'placeholder', 11650)] },
      text,
    );

    expect(scene.nodes.map((n) => n.label)).toContain('Altro');
    expect(scene.nodes.map((n) => n.label)).not.toContain('placeholder');
  });

  it('draws no grey island when nothing is left over', () => {
    const scene = themesScene({ ...answer, unthemed: { memories: 0, entities: 0 } }, text);
    expect(scene.nodes.some((n) => n.id === 'none')).toBe(false);
  });

  it('leaves the packing undone for a list, which has no use for places', () => {
    const scene = themesScene(answer, text, false);
    expect(scene.nodes.every((n) => n.x === 0 && n.y === 0)).toBe(true);
    expect(scene.nodes).toHaveLength(4);
  });

  it('gives a theme the same colour in every run', () => {
    expect(colourOfId('th-0123456789')).toBe(colourOfId('th-0123456789'));
    const colours = new Set(Array.from({ length: 40 }, (_, i) => colourOfId(`th-${i}abcdef`)));
    expect(colours.size).toBeGreaterThan(4);
    expect([...colours].every((c) => c >= 0 && c < 8)).toBe(true);
  });
});

describe('entitiesScene', () => {
  const answer: ThemeEntitiesAnswer = {
    theme: { id: 'th-1', name: 'Seaview', memories: 100 },
    total: 40,
    nodes: [
      { id: 'a', name: 'Seaview', mentions: 600, firstSeen: null, lastSeen: null },
      { id: 'b', name: 'Mario Rossi', mentions: 300, firstSeen: null, lastSeen: null },
      { id: 'c', name: 'Postgres', mentions: 12, firstSeen: null, lastSeen: null },
    ],
    edges: [
      { a: 'a', b: 'b', weight: 50 },
      { a: 'b', b: 'ghost', weight: 9 },
    ],
  };

  it('makes the more named entity bigger, and links only entities the scene holds', () => {
    const scene = entitiesScene(answer, 2, text);

    expect(scene.nodes.map((n) => n.label)).toEqual(['Seaview', 'Mario Rossi', 'Postgres']);
    expect(scene.nodes[0].r).toBeGreaterThan(scene.nodes[2].r);
    expect(scene.edges).toEqual([{ a: 0, b: 1, weight: 50 }]);
    expect(scene.nodes.every((n) => n.colour === 2)).toBe(true);
  });

  const crowd: ThemeEntitiesAnswer = {
    theme: { id: 'th-1', name: 'Seaview', memories: 5000 },
    total: 240,
    nodes: Array.from({ length: 240 }, (_, i) => ({
      id: `e${i}`,
      name: `Entity ${i}`,
      mentions: 1000 - i,
      firstSeen: null,
      lastSeen: null,
    })),
    edges: Array.from({ length: 600 }, (_, i) => ({
      a: `e${(i * 5) % 240}`,
      b: `e${(i * 11 + 3) % 240}`,
      weight: 2 + (i % 50),
    })).filter((l) => l.a !== l.b),
  };

  it('opens on the most named few and draws more only when asked', () => {
    const first = entitiesScene(crowd, 0, text, false);
    expect(first.nodes).toHaveLength(ENTITIES_FIRST);
    expect(first.nodes[0].label).toBe('Entity 0');
    expect(entitiesScene(crowd, 0, text, false, ENTITIES_FIRST + ENTITIES_MORE).nodes).toHaveLength(
      ENTITIES_FIRST + ENTITIES_MORE,
    );
    expect(entitiesScene(crowd, 0, text, false, 9999).nodes).toHaveLength(240);
  });

  it('keeps each entity’s strongest links only, so a crowd stays a map and not a hairball', () => {
    const scene = entitiesScene(crowd, 0, text, false, 240);
    const degree = new Array(240).fill(0);
    for (const edge of scene.edges) {
      degree[edge.a] += 1;
      degree[edge.b] += 1;
    }

    expect(scene.edges.length).toBeLessThan(crowd.edges.length);
    const incident = (i: number) => crowd.edges.filter((l) => l.a === `e${i}` || l.b === `e${i}`);
    for (let i = 0; i < 240; i += 1) {
      if (incident(i).length <= 3) {
        expect(degree[i]).toBe(incident(i).length);
      }
    }
    const best = Math.max(...crowd.edges.map((l) => l.weight));
    expect(scene.edges.some((edge) => edge.weight === best)).toBe(true);
  });
});

describe('memoriesScene', () => {
  const items = [
    { id: 'm1', text: 'Newest', type: 'world' as const, at: '2026-11-30T10:00:00Z' },
    { id: 'm2', text: 'Middle', type: 'experience' as const, at: '2026-06-15T10:00:00Z' },
    { id: 'm3', text: 'Oldest', type: 'observation' as const, at: '2026-01-01T10:00:00Z' },
    { id: 'm4', text: 'No day', type: null, at: null },
  ];

  it('puts the entity in the middle, a dot a memory, and lighter ones for older days', () => {
    const scene = memoriesScene({ id: 'e1', name: 'Mario Rossi' }, items, 0, text);
    const dots = scene.nodes.filter((n) => n.kind === 'memory');

    expect(scene.nodes[0]).toMatchObject({ kind: 'centre', label: 'Mario Rossi', x: 0, y: 0 });
    expect(dots).toHaveLength(4);
    expect(dots[0].age).toBe(0);
    expect(dots[2].age).toBe(1);
    expect(dots[1].age).toBeGreaterThan(0);
    expect(dots[1].age).toBeLessThan(1);
    expect(dots[3].age).toBe(0.5);
    expect(scene.edges).toHaveLength(4);
  });

  it('opens on the newest few memories and draws more only when asked', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      id: `m${i}`,
      text: `Memory ${i}`,
      type: 'world' as const,
      at: new Date(Date.UTC(2026, 10, 30) - i * 86_400_000).toISOString(),
    }));
    const dots = (limit?: number) =>
      memoriesScene({ id: 'e', name: 'E' }, many, 0, text, false, limit).nodes.filter(
        (n) => n.kind === 'memory',
      );

    expect(dots()).toHaveLength(MEMORIES_FIRST);
    expect(dots()[0].id).toBe('m0');
    expect(dots(MEMORIES_FIRST + MEMORIES_MORE)).toHaveLength(MEMORIES_FIRST + MEMORIES_MORE);
    expect(dots(9999)).toHaveLength(200);
  });

  it('keeps a memory’s words whole for the list, and a short label for the map', () => {
    const long = 'word '.repeat(80).trim();
    const scene = memoriesScene(
      { id: 'e1', name: 'X' },
      [{ id: 'm', text: long, type: null, at: null }],
      0,
      text,
    );
    const dot = scene.nodes[1];

    expect(dot.full).toBe(long);
    expect(dot.label.length).toBeLessThanOrEqual(45);
    expect(dot.label.endsWith('\u2026')).toBe(true);
  });
});

describe('snippet', () => {
  it('cuts at a word, never in the middle of one, and says it cut', () => {
    expect(snippet('one two three four five six seven eight nine ten eleven twelve', 20)).toBe(
      'one two three four\u2026',
    );
    expect(snippet('short', 20)).toBe('short');
  });
});
