import { boundsOf, layoutForce, layoutRings, packCircles } from './layout';
import type { Bounds } from './layout';
import type { MemoryType } from '../MemoryBrowser/types';
import { NO_THEME, themeLabel } from './types';
import type {
  EntityKind,
  MapLevel,
  MapLink,
  MapMemory,
  MapTheme,
  ThemeEntitiesAnswer,
  ThemesAnswer,
} from './types';

/**
 * How much a level opens with, and how much each "Mostra altri" adds (owner, 2026-12-02): a theme opens on its 60 most named people and things, a person on
 * their 50 newest memories. The rest is a click away, and in the list.
 */
export const ENTITIES_FIRST = 60;
export const ENTITIES_MORE = 60;
export const MEMORIES_FIRST = 50;
export const MEMORIES_MORE = 50;

/** How many colours the palette has (`--series-1` to `--series-8`); the island of what no theme took is grey, not one of them. */
export const SERIES = 8;
export const GREY = -1;

export type SceneNode = {
  /** Unique in the scene, and the same across a redraw: `theme:<id>`, `entity:<id>`, `memory:<id>`. */
  key: string;
  id: string;
  kind: 'theme' | 'entity' | 'memory' | 'centre';
  x: number;
  y: number;
  /** World units. */
  r: number;
  label: string;
  /** What the tooltip and the list say after the name. */
  detail: string;
  /** The short second line drawn under an island's name. */
  sub?: string;
  colour: number;
  /** The more it weighs, the sooner its label is kept. */
  weight: number;
  /** What a person or thing is, drawn as its shape (an entity and the centre of a memory level). */
  entityKind?: EntityKind;
  memoryType?: MemoryType | null;
  /** A memory's words whole (as the server cut them), for the list; the label is shorter. */
  full?: string;
  /** The day a memory is about. */
  at?: string | null;
  /** 0 for the newest memory of the scene, 1 for the oldest. */
  age?: number;
};

export type SceneEdge = { a: number; b: number; weight: number };

export type Scene = {
  level: MapLevel;
  nodes: SceneNode[];
  edges: SceneEdge[];
  bounds: Bounds;
};

/** What the scenes say, already in the person's words: the map draws no string of its own. */
export type SceneText = {
  noTheme: string;
  /** What the bank's catch-all "placeholder" theme is called to the person. */
  otherTheme: string;
  themeDetail: (theme: { memories: number; entities: number }) => string;
  themeSub: (memories: number) => string;
  /** What a kind is called to the person. */
  kindName: (kind: EntityKind) => string;
  entityDetail: (mentions: number, kind: EntityKind) => string;
  memoryDetail: (when: string | null, type: MemoryType | null) => string;
};

/** One colour per theme id, the same every time (a theme keeps its id across runs, so it keeps its colour). */
export function colourOfId(id: string): number {
  let hash = 5381;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 33 + id.charCodeAt(i)) >>> 0;
  }
  return hash % SERIES;
}

/** The map is wider than it is tall, and the islands are packed to match. */
const ISLAND_ASPECT = 1.7;
const ISLAND_MIN = 34;
const ISLAND_SPAN = 170;
/** The air between islands: wide enough that a link between two islands next to each other still shows as a bridge, not as a seam. */
const ISLAND_GAP = 28;

/**
 * Each island and each entity keeps its strongest few links in the picture: every pair that was ever named together, or that shares one thing, would be a hairball, not a
 * map. Between islands the map keeps at most `LINKS_MAX` in all, however many islands there are.
 */
export const LINKS_PER_NODE = 3;
export const LINKS_MAX = 60;

/**
 * The links worth drawing: those that are among the strongest `perNode` of either of their ends, the strongest first, and at most `max` of them. `ends` maps
 * an id to the index of its node. A link to an id that is not drawn, or to itself, is dropped.
 */
export function strongestLinks(
  links: readonly MapLink[],
  ends: ReadonlyMap<string, number>,
  perNode: number,
  max = Infinity,
): SceneEdge[] {
  const among: SceneEdge[] = [];
  for (const link of links) {
    const a = ends.get(link.a);
    const b = ends.get(link.b);
    if (a === undefined || b === undefined || a === b || !(link.weight > 0)) continue;
    among.push({ a, b, weight: link.weight });
  }
  const incident = new Map<number, SceneEdge[]>();
  for (const edge of among) {
    for (const end of [edge.a, edge.b]) {
      const own = incident.get(end);
      if (own) own.push(edge);
      else incident.set(end, [edge]);
    }
  }
  const kept = new Set<SceneEdge>();
  for (const own of incident.values()) {
    own
      .sort((x, y) => y.weight - x.weight)
      .slice(0, perNode)
      .forEach((edge) => kept.add(edge));
  }
  return among
    .filter((edge) => kept.has(edge))
    .sort((x, y) => y.weight - x.weight)
    .slice(0, max);
}

/** The themes as islands sized by how much is remembered (the area follows the memories), the grey one for what no theme took last in the order. */
export function themesScene(answer: ThemesAnswer, text: SceneText, place = true): Scene {
  const islands: {
    id: string;
    label: string;
    memories: number;
    entities: number;
    colour: number;
  }[] = answer.themes.map((theme: MapTheme) => ({
    id: theme.id,
    label: themeLabel(theme.name, text.otherTheme),
    memories: theme.memories,
    entities: theme.entities,
    colour: colourOfId(theme.id),
  }));
  if (answer.unthemed != null && answer.unthemed.memories > 0) {
    islands.push({
      id: NO_THEME,
      label: text.noTheme,
      memories: answer.unthemed.memories,
      entities: answer.unthemed.entities,
      colour: GREY,
    });
  }
  const most = Math.max(1, ...islands.map((island) => island.memories));
  const ordered = [...islands].sort((a, b) => b.memories - a.memories);
  const radii = ordered.map(
    (island) => ISLAND_MIN + ISLAND_SPAN * Math.sqrt(island.memories / most),
  );
  /** A list needs the nodes and their order, not their places: the packing is left undone. */
  const circles = place
    ? packCircles(radii, ISLAND_GAP, ISLAND_ASPECT)
    : radii.map((r) => ({ x: 0, y: 0, r }));
  const nodes: SceneNode[] = ordered.map((island, at) => ({
    key: `theme:${island.id}`,
    id: island.id,
    kind: 'theme',
    x: circles[at].x,
    y: circles[at].y,
    r: circles[at].r,
    label: island.label,
    detail: text.themeDetail(island),
    sub: text.themeSub(island.memories),
    colour: island.colour,
    weight: island.memories,
  }));
  const edges = strongestLinks(
    answer.links,
    new Map(nodes.map((node, index) => [node.id, index])),
    LINKS_PER_NODE,
    LINKS_MAX,
  );
  return { level: 'themes', nodes, edges, bounds: boundsOf(nodes, 20) };
}

const ENTITY_MIN = 11;
const ENTITY_SPAN = 19;
/** The cloud is stretched sideways, to fill a map that is wider than it is tall. */
const ENTITY_ASPECT = 1.6;

/**
 * The entities of a theme: bigger the more they are named, linked where they are named together (each one's strongest links). The most named sits in
 * the middle of the cloud. `limit` of them are drawn, the most named first.
 */
export function entitiesScene(
  answer: ThemeEntitiesAnswer,
  colour: number,
  text: SceneText,
  place = true,
  limit = ENTITIES_FIRST,
): Scene {
  const shown = answer.nodes.slice(0, limit);
  const most = Math.max(1, ...shown.map((node) => node.mentions));
  const radii = shown.map(
    (node) => ENTITY_MIN + ENTITY_SPAN * (Math.log1p(node.mentions) / Math.log1p(most)),
  );
  const edges = strongestLinks(
    answer.edges,
    new Map(shown.map((node, index) => [node.id, index])),
    LINKS_PER_NODE,
  );
  const spots = place ? layoutForce(radii, edges) : radii.map(() => ({ x: 0, y: 0 }));
  const nodes: SceneNode[] = shown.map((node, index) => ({
    key: `entity:${node.id}`,
    id: node.id,
    kind: 'entity',
    x: spots[index].x * (place ? ENTITY_ASPECT : 1),
    y: spots[index].y,
    r: radii[index],
    label: node.name,
    detail: text.entityDetail(node.mentions, node.kind),
    colour,
    weight: node.mentions,
    entityKind: node.kind,
  }));
  return { level: 'entities', nodes, edges, bounds: boundsOf(nodes, 40) };
}

const CENTRE_R = 34;
const DOT_R = 7;
const WORDS_SHOWN = 44;

/** A memory's words cut to a label's length, at a word, never in the middle of one. */
export function snippet(value: string, max = WORDS_SHOWN): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) {
    return flat;
  }
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}

/** The memories around one entity on rings, the newest nearest; the entity is the centre. `items` come newest first and `limit` of them are drawn. */
export function memoriesScene(
  entity: { id: string; name: string; kind: EntityKind },
  items: readonly MapMemory[],
  colour: number,
  text: SceneText,
  place = true,
  limit = MEMORIES_FIRST,
): Scene {
  const shown = items.slice(0, limit);
  const spots = place
    ? layoutRings(shown.length, DOT_R, CENTRE_R + 52)
    : shown.map(() => ({ x: 0, y: 0 }));
  const times = shown.map((item) => (item.at ? Date.parse(item.at) : NaN)).filter(Number.isFinite);
  const newest = Math.max(...times, 0);
  const oldest = Math.min(...times, newest);
  const centre: SceneNode = {
    key: `entity:${entity.id}`,
    id: entity.id,
    kind: 'centre',
    x: 0,
    y: 0,
    r: CENTRE_R,
    label: entity.name,
    detail: text.kindName(entity.kind),
    colour,
    weight: Number.MAX_SAFE_INTEGER,
    entityKind: entity.kind,
  };
  const dots: SceneNode[] = shown.map((item, index) => {
    const when = item.at ? Date.parse(item.at) : NaN;
    return {
      key: `memory:${item.id}`,
      id: item.id,
      kind: 'memory',
      x: spots[index].x,
      y: spots[index].y,
      r: DOT_R,
      label: snippet(item.text),
      detail: text.memoryDetail(item.at, item.type),
      colour,
      weight: shown.length - index,
      memoryType: item.type,
      full: item.text,
      at: item.at,
      age: Number.isFinite(when) && newest > oldest ? (newest - when) / (newest - oldest) : 0.5,
    };
  });
  const nodes = [centre, ...dots];
  return {
    level: 'memories',
    nodes,
    edges: dots.map((_, index) => ({ a: 0, b: index + 1, weight: 1 })),
    bounds: boundsOf(nodes, 40),
  };
}
