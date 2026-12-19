import type { MemoryItem, MemoryType } from '../MemoryBrowser/types';

/** What `GET /api/memory-browser/map/*` answers (`api/server/services/memoryMap.js`). The bank is never named: the server holds it. */

/** The island of the memories no theme took. */
export const NO_THEME = 'none';

/** What the memory gate's catalogue says a person or thing is: one shape each on the map. `other` is also what it has not judged yet. */
export const ENTITY_KINDS = ['person', 'organisation', 'place', 'project', 'other'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export type MapTheme = {
  id: string;
  name: string;
  aliases: string[];
  entities: number;
  memories: number;
  firstSeen: string | null;
  lastSeen: string | null;
  /** The most named entities of the theme, as names. */
  top: string[];
};

export type ThemesAnswer = {
  updatedAt: string | null;
  /** The biggest themes, at most as many as the map draws. */
  themes: MapTheme[];
  /** Two themes that share people or things (`a` and `b` are theme ids), with how many they share. */
  links: MapLink[];
  /** How many themes there are in all. */
  totalThemes: number;
  /** Every theme's memories, plus the ones no theme took. */
  memories: number;
  unthemed: { memories: number; entities: number } | null;
  /** Entities named more often than any theme holds: hidden at every level. */
  hubs: string[];
};

export type MapEntity = {
  id: string;
  name: string;
  kind: EntityKind;
  mentions: number;
  firstSeen: string | null;
  lastSeen: string | null;
};

/** Two ends (entity ids inside a theme, theme ids between themes) and how strongly they are tied. */
export type MapLink = { a: string; b: string; weight: number };

export type ThemeEntitiesAnswer = {
  theme: { id: string; name: string | null; memories: number };
  /** All the theme's entities in the window; `nodes` holds the most named of them. */
  total: number;
  nodes: MapEntity[];
  edges: MapLink[];
};

/** A memory as a dot of the map: its words (cut), its kind and the day it is about. */
export type MapMemory = { id: string; text: string; type: MemoryType | null; at: string | null };

export type EntityMemoriesAnswer = {
  kind: EntityKind;
  total: number;
  items: MapMemory[];
  nextOffset: number | null;
};

export type MemoryDetail = MemoryItem & {
  theme: { id: string; name: string } | null;
  entities: { id: string; name: string }[];
  related: MapMemory[];
};

export type SearchAnswer = {
  themes: { id: string; name: string; memories: number }[];
  entities: {
    id: string;
    name: string;
    mentions: number;
    kind: EntityKind;
    theme: { id: string; name: string } | null;
  }[];
  memories: (MapMemory & {
    theme: { id: string; name: string } | null;
    entity: { id: string; name: string } | null;
  })[];
};

/** Where the map is: nothing chosen is the themes, a theme is its entities, an entity is its memories. */
export type MapPath = {
  theme: { id: string; name: string | null } | null;
  entity: { id: string; name: string } | null;
};

export type MapLevel = 'themes' | 'entities' | 'memories';

export const levelOf = (path: MapPath): MapLevel => {
  if (path.entity != null) return 'memories';
  return path.theme != null ? 'entities' : 'themes';
};

/** The bank's catch-all theme is literally called "placeholder": no person should read that, so it is shown as `other`. */
export const themeLabel = (name: string, other: string): string =>
  name.trim().toLowerCase() === 'placeholder' ? other : name;
