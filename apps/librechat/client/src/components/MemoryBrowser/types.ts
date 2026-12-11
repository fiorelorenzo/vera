import type { TranslationKeys } from '~/hooks';

/** What `GET /api/memory-browser/items` answers (`api/server/routes/memoryBrowser.js`). */
export type MemoryType = 'world' | 'experience' | 'observation';

export const MEMORY_TYPES: readonly MemoryType[] = ['world', 'experience', 'observation'];

/** Where an item came from, in the terms the memory bank records: a document, other memories, or nothing. */
export type MemoryProvenance =
  | { kind: 'document'; documentId: string; context: string | null; retainedAt: string | null }
  | {
      kind: 'derived';
      sourceCount: number;
      /** Distinct documents of the sources that could be read; at most three are listed. */
      documentCount: number;
      documents: { documentId: string; retainedAt: string | null }[];
      retainedAt: string | null;
    }
  | { kind: 'none' };

/** Which archive the page reads: the person's own, or the group's (`TENANT_GROUP_MEMORY_URL`). */
export type MemoryArchive = 'mine' | 'group';

/** A tag of the archive and how many memories carry it: the filter chips. */
export type MemoryTag = { tag: string; count: number };

/** Every tag of the archive, most used first: the page shows the first few and holds the rest under "Altri tag". */
export type MemoryTagsPage = { tags: MemoryTag[] };

/** The time windows the list offers, as a day range of "today" backwards; `all` is no window. */
export const MEMORY_WINDOWS = ['all', 'days30', 'days90', 'year'] as const;
export type MemoryWindow = (typeof MEMORY_WINDOWS)[number];

/** The words each window goes by, in the chips and wherever a view says it is cut by one. */
export const WINDOW_KEY: Record<MemoryWindow, TranslationKeys> = {
  all: 'com_memory_window_all',
  days30: 'com_memory_window_days30',
  days90: 'com_memory_window_days90',
  year: 'com_memory_window_year',
};

export type MemoryItem = {
  id: string;
  /** Data, in whatever language it was retained in: never translated here. */
  text: string;
  type: MemoryType | null;
  tags: string[];
  invalidated: boolean;
  edited: boolean;
  /** The bank's own defence replaced a sensitive value with a `[REDACTED:...]` mark. */
  redacted: boolean;
  /** The day the memory is about (ISO), the axis the list is ordered and cut by; the headings group on it. */
  at: string | null;
  /** The signed-in person may remove it: a world or experience memory, still valid, in an archive they may remove from. */
  removable: boolean;
  /** Group archive, admins only: the name of the person who added it, when the head can resolve one. */
  addedBy?: string;
  provenance: MemoryProvenance;
};

export type MemoryPage = {
  /** For display only: the bank is bound by the server and never sent by the page. */
  bank: string | null;
  items: MemoryItem[];
  counts: Record<MemoryType | 'all', number>;
  nextOffset: number | null;
  /** Operations the bank is still working through (a retain takes a while). */
  retaining: number;
};

/** What `GET/POST /api/memory-browser/cleanup` answers (the memory gate's status, `api/server/routes/memoryBrowser.js`). */
export type CleanupReport = {
  bank: string;
  trigger: 'schedule' | 'manual';
  startedAt: string;
  finishedAt: string | null;
  outcome: 'done' | 'partial' | 'failed';
  counts: {
    duplicates: number;
    incomplete: number;
    stale: number;
    /** The merge step (LOR-889); absent from a report written before it. */
    merged?: number;
    mergedInto?: number;
    narration?: number;
    modelsRefreshed: number;
    modelsRemoved: number;
    operationsRemoved: number;
    consolidationRecovered: number;
  };
  remaining: number;
  errors: string[];
};

export type CleanupStatus = {
  bank: string;
  running: boolean;
  schedule: {
    every: 'daily' | 'weekly' | 'off';
    at: string;
    timezone: string;
    next: string | null;
  };
  last: CleanupReport | null;
};
