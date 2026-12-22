import type { MemoryItem, MemoryType } from '../MemoryBrowser/types';

/** What `GET /api/memory-browser/map/*` answers besides the layout (`api/server/services/memoryMap.js`, `memoryLayout.js`). The bank is never named: the server holds it. */

/** A memory as a point of the map: its first words, its kind and the day it is about, and its place in the layout. */
export type MapMemory = {
  id: string;
  index: number;
  text: string;
  type: MemoryType | null;
  at: string | null;
};

export type PointAnswer = { memory: MapMemory; neighbours: MapMemory[] };

export type SnippetsAnswer = { points: MapMemory[] };

export type LocateAnswer = { version: string; points: { id: string; index: number }[] };

export type MemoryDetail = MemoryItem & { theme: { id: string; name: string } | null };

export type SearchAnswer = {
  themes: { id: string; name: string; memories: number }[];
  memories: (Omit<MapMemory, 'index'> & { theme: { id: string; name: string } | null })[];
};

/** The bank's catch-all theme is literally called "placeholder": no person should read that, so it is shown as `other`. */
export const themeLabel = (name: string, other: string): string =>
  name.trim().toLowerCase() === 'placeholder' ? other : name;
