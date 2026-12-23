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
  /** How many memories there are under the same search, tags and period, whatever the kind. */
  counts: { all: number };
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
    /** The merge step; absent from a report written before it. */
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

/** What the cleanup found out about two memories of one archive that cannot both hold (`GET /api/memory-browser/questions`, the memory gate's `conflicts.mjs`). */
export const QUESTION_CLASSES = [
  'stale_state',
  'superseded',
  'detail_mismatch',
  'real_conflict',
  'different_context',
  'intent_decision',
  // A memory against a rule of the person's always-on text, a skill of their library, or a team skill (the group archive's questions only).
  'rule_conflict',
  'skill_conflict',
  'team_skill_conflict',
] as const;
export type QuestionClass = (typeof QUESTION_CLASSES)[number];

/** One side of a question: the memory as retained, when it was recorded and the tags it carries. Data, never translated. */
export type QuestionSide = {
  id: string;
  text: string;
  type: MemoryType | null;
  date: string | null;
  tags: string[];
};

/** What a question is about: two memories, or a memory and a rule or a skill (`rule` and `skill` carry the memory as `a` and the passage of the rule or skill as `b`). */
export type QuestionKind = 'memory' | 'rule' | 'skill';

/** An open question. `a` is the memory recorded first, `b` the one recorded after it; for a rule or a skill `a` is the memory and `b` the passage it contradicts. */
export type MemoryQuestion = {
  id: string;
  /** Absent from a gate that predates the kinds: a pair of memories. */
  kind?: QuestionKind;
  a: QuestionSide;
  b: QuestionSide;
  class: QuestionClass;
  /** The memory model's own words about why the pair is a question; data. */
  reason: string;
  /** 0 changes how voices act, 1 is money and dates, 2 the rest. */
  priority: 0 | 1 | 2;
  createdAt: string;
  /** The person put it off ("later"): it sits at the end of its group. */
  deferred: boolean;
  /** The person undid a settlement of the cleanup, so this is theirs to decide. */
  undone: boolean;
  /** Offered for "both hold": stored, and both memories put away, only when the person says yes. */
  proposedRewrite?: string;
  /** A rule's question: the file of the always-on text and what the proposal would leave in place of the passage (absent when the rule is the newer text). */
  rule?: { target: string; after?: string };
  /** A skill's question: `library` (the person's own) or `team` (the group archive's, an administrator's), and what the excerpt would read after the edit. */
  skill?: { scope: 'library' | 'team'; name: string; after?: string };
  /** The rule or skill was changed after the memory was recorded: it is likelier to be right, so no rewrite is proposed and the first answer is that the memory is out of date. */
  sourceNewer?: boolean;
};

/** What the cleanup settled by itself: the memory it put away (`settled.side`) and the one that replaced it. */
export type SettledQuestion = {
  id: string;
  a: QuestionSide;
  b: QuestionSide;
  class: QuestionClass;
  reason: string;
  /**
   * Who settled it: the cleanup by itself, a voice that recorded a correction, the person's own answer to a question about a rule or a skill, or the cleanup's second look (`recheck`), which
   * found no contradiction in a question made earlier and closed it with no memory put away. Either way it can be undone.
   */
  source: 'cleanup' | 'correction' | 'rule' | 'skill' | 'recheck';
  /** A `recheck` item says what its question was about, so the sides are named for it: two memories, or a memory and a rule or a skill. */
  kind?: QuestionKind;
  rule?: { target: string };
  skill?: { scope: 'library' | 'team'; name: string };
  /** `invalidated` and `side` are null for a `recheck` item: no memory was put away. */
  settled: { invalidated: string | null; side: 'a' | 'b' | null; at: string };
};

export type QuestionsPage = {
  bank: string;
  open: MemoryQuestion[];
  openCount: number;
  nextOffset: number | null;
  /** The last seven days, newest first, at most 100. */
  settled: SettledQuestion[];
  /** The changes the cleanup made by itself; the questions its second look closed are counted apart in `dismissedCount`, though listed in `settled`. */
  settledCount: number;
  dismissedCount: number;
  since: string;
};

/** What a person may answer. `both` carries `applyRewrite` only when they said yes to the proposed rewrite. */
export type QuestionAnswer =
  | { kind: 'keep_a' | 'keep_b' | 'later' }
  | { kind: 'update_rule' | 'update_skill' | 'memory_wrong' }
  | { kind: 'both'; applyRewrite: boolean }
  | { kind: 'own'; text: string };

/** The person's own memory switch (`GET /api/memory-browser/pause`). */
export type PauseStatus = { bank: string; paused: boolean; at: string | null; by: string | null };
