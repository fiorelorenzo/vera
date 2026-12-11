/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The rules of a coding agent's transcript that have nothing to do with React (LOR-716, section
 * "Coding agents in their conversation" of docs/design/analysis-providers-usage-runs.md): how the typed
 * events of a run (`packages/harness/run-events.mjs`) fold into rows, when a run of tool calls folds into
 * one burst, when a thought is still being thought, how a diff is drawn and counted, and what the end
 * strip adds up. Pure, so each rule is a unit test and not a render. The shapes of the burst and the
 * summary follow the owner's loombox (`tool-call-bursts.ts`, `turn-review.ts`, `diff.ts`).
 */

/** One typed event as `GET /api/tenant/runs/:id/events` returns it. Only the fields the transcript reads. */
export interface RunEvent {
  seq: number;
  at?: string;
  type: string;
  [field: string]: unknown;
}

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'diff'; path: string; oldText: string | null; newText: string }
  | { type: 'terminal'; terminalId?: string; output: string }
  | { type: 'image'; mimeType?: string; uri?: string }
  | { type: 'link'; name?: string; uri?: string };

export interface ToolItem {
  kind: 'tool';
  id: string;
  title: string;
  toolKind: string;
  status: ToolStatus;
  /** A short label of what it does: the command, the path. */
  input: string | null;
  content: ContentBlock[];
  locations: { path: string; line?: number }[];
}

export interface ThoughtItem {
  kind: 'thought';
  id: string;
  text: string;
  /** True only while it is the last thing the agent did and the run is live. */
  thinking: boolean;
  /** Frozen once the thought is folded: the time between its first and last chunk. Null when the events carry no times. */
  durationMs: number | null;
}

export type TranscriptItem =
  | { kind: 'message'; id: string; text: string; final: boolean }
  | { kind: 'user'; id: string; text: string }
  | ThoughtItem
  | ToolItem
  | { kind: 'plan'; id: string; entries: PlanEntry[] }
  | { kind: 'permission'; id: string; title: string; status: string; outcome: string | null }
  /** What the person wrote to the agent or to one of its helpers (LOR-1116): `to` is `agent` or the helper's id. */
  | { kind: 'person'; id: string; to: string; text: string; via: string }
  /** The agent's plan waiting for the person, and what became of it (LOR-1117). */
  | {
      kind: 'plan-proposal';
      id: string;
      title: string;
      status: 'asked' | 'approved' | 'refine' | 'cancelled' | 'expired';
      feedback: string | null;
    }
  /** The agent's own question, and what became of it (LOR-1117): `answers` is the person's answers, one line per question. */
  | {
      kind: 'ask';
      id: string;
      status: 'asked' | 'answered' | 'cancelled' | 'refused' | 'expired';
      text: string;
      answers: string | null;
    }
  | { kind: 'notice'; id: string; severity: 'info' | 'error'; text: string }
  | { kind: 'truncated'; id: string; maxBytes: number | null };

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface RunEndInfo {
  ok: boolean | null;
  stopReason: string | null;
  durationMs: number | null;
  costUsd: number | null;
  error: string | null;
}

export interface FoldedTranscript {
  items: TranscriptItem[];
  ended: RunEndInfo | null;
  truncated: boolean;
}

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const timeOf = (value: unknown): number => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? NaN : at;
};

function contentOf(event: RunEvent): ContentBlock[] | null {
  if (Array.isArray(event.content)) {
    return (event.content as ContentBlock[]).filter(
      (block) => block != null && typeof block === 'object' && typeof block.type === 'string',
    );
  }
  // Older files carry the clipped output of a call, not its content list.
  if (typeof event.output === 'string' && event.output !== '') {
    return [{ type: 'text', text: event.output }];
  }
  return null;
}

/**
 * Folds the events, in order, into the rows of the transcript. A tool call is ONE row whose later events
 * (same `id`) update it in place; the plan is ONE row replaced whole by every `plan` event; a thought is
 * `thinking` only while nothing came after it and the run is `live`. `commands`, `mode`, `config`, `usage`
 * and the like are not rows: the header and the end strip read what they need from the run itself.
 */
export function foldTranscript(
  events: readonly RunEvent[],
  { live }: { live: boolean },
): FoldedTranscript {
  const items: TranscriptItem[] = [];
  const toolAt = new Map<string, number>();
  const permAt = new Map<string, number>();
  const proposalAt = new Map<string, number>();
  const askAt = new Map<string, number>();
  let planAt = -1;
  let ended: RunEndInfo | null = null;
  let truncated = false;
  const thoughtTimes = new Map<string, { from: number; to: number }>();

  for (const e of events) {
    const id = `event:${e.seq}`;
    switch (e.type) {
      case 'message': {
        const text = asString(e.text).trim();
        if (text) {
          items.push({ kind: 'message', id, text, final: e.final === true });
        }
        break;
      }
      case 'user': {
        const text = asString(e.text).trim();
        if (text) {
          items.push({ kind: 'user', id, text });
        }
        break;
      }
      case 'thought': {
        const text = asString(e.text).trim();
        if (!text) {
          break;
        }
        items.push({ kind: 'thought', id, text, thinking: false, durationMs: null });
        thoughtTimes.set(id, { from: timeOf(e.startedAt), to: timeOf(e.endedAt) });
        break;
      }
      case 'tool': {
        const toolId = asString(e.id) || id;
        const at = toolAt.get(toolId);
        const content = contentOf(e);
        const locations = Array.isArray(e.locations)
          ? (e.locations as { path: string; line?: number }[]).filter(
              (l) => l && typeof l.path === 'string',
            )
          : null;
        if (at == null) {
          toolAt.set(toolId, items.length);
          items.push({
            kind: 'tool',
            id: toolId,
            title: asString(e.title) || toolId,
            toolKind: asString(e.toolKind) || 'other',
            status: (asString(e.status) as ToolStatus) || 'pending',
            input: asString(e.input) || null,
            content: content ?? [],
            locations: locations ?? [],
          });
        } else {
          const prev = items[at] as ToolItem;
          items[at] = {
            ...prev,
            title: asString(e.title) || prev.title,
            toolKind: asString(e.toolKind) || prev.toolKind,
            status: (asString(e.status) as ToolStatus) || prev.status,
            input: asString(e.input) || prev.input,
            content: content ?? prev.content,
            locations: locations ?? prev.locations,
          };
        }
        break;
      }
      case 'plan': {
        const entries = (Array.isArray(e.entries) ? e.entries : []).map((entry: PlanEntry) => ({
          content: asString(entry?.content),
          status:
            entry?.status === 'completed' || entry?.status === 'in_progress'
              ? entry.status
              : 'pending',
        })) as PlanEntry[];
        if (planAt === -1) {
          planAt = items.length;
          items.push({ kind: 'plan', id, entries });
        } else {
          items[planAt] = { kind: 'plan', id: (items[planAt] as { id: string }).id, entries };
        }
        break;
      }
      case 'permission': {
        const permId = asString(e.id) || id;
        const row = {
          kind: 'permission' as const,
          id: permId,
          title: asString(e.title) || permId,
          status: asString(e.status),
          outcome: asString(e.outcome) || asString(e.decision) || null,
        };
        const at = permAt.get(permId);
        if (at == null) {
          permAt.set(permId, items.length);
          items.push(row);
        } else {
          items[at] = row;
        }
        break;
      }
      case 'person': {
        const text = asString(e.text).trim();
        if (text) {
          items.push({
            kind: 'person',
            id,
            to: asString(e.to) || 'agent',
            text,
            via: asString(e.via),
          });
        }
        break;
      }
      case 'plan.proposed': {
        const proposalId = asString(e.id) || id;
        const at = proposalAt.get(proposalId);
        const prev =
          at == null ? null : (items[at] as Extract<TranscriptItem, { kind: 'plan-proposal' }>);
        const row = {
          kind: 'plan-proposal' as const,
          id: `plan-proposal:${proposalId}`,
          title: asString(e.title) || prev?.title || '',
          status: (asString(e.status) || prev?.status || 'asked') as Extract<
            TranscriptItem,
            { kind: 'plan-proposal' }
          >['status'],
          feedback: asString(e.feedback) || prev?.feedback || null,
        };
        if (at == null) {
          proposalAt.set(proposalId, items.length);
          items.push(row);
        } else {
          items[at] = row;
        }
        break;
      }
      case 'ask': {
        const askId = asString(e.id) || id;
        const at = askAt.get(askId);
        const prev = at == null ? null : (items[at] as Extract<TranscriptItem, { kind: 'ask' }>);
        const row = {
          kind: 'ask' as const,
          id: `ask:${askId}`,
          status: (asString(e.status) || prev?.status || 'asked') as Extract<
            TranscriptItem,
            { kind: 'ask' }
          >['status'],
          text: asString(e.text) || prev?.text || '',
          answers: asString(e.answers) || prev?.answers || null,
        };
        if (at == null) {
          askAt.set(askId, items.length);
          items.push(row);
        } else {
          items[at] = row;
        }
        break;
      }
      case 'notice':
        items.push({
          kind: 'notice',
          id,
          severity: e.severity === 'error' ? 'error' : 'info',
          text: [asString(e.title), asString(e.description)].filter(Boolean).join(': '),
        });
        break;
      case 'error':
        items.push({ kind: 'notice', id, severity: 'error', text: asString(e.message) });
        break;
      case 'needs-login':
        items.push({ kind: 'notice', id, severity: 'error', text: asString(e.message) });
        break;
      case 'truncated':
        truncated = true;
        items.push({
          kind: 'truncated',
          id,
          maxBytes: typeof e.maxBytes === 'number' ? e.maxBytes : null,
        });
        break;
      case 'run.ended': {
        const usage = (e.usage ?? {}) as { costUsd?: unknown };
        ended = {
          ok: typeof e.ok === 'boolean' ? e.ok : null,
          stopReason: asString(e.stopReason) || null,
          durationMs: typeof e.durationMs === 'number' ? e.durationMs : null,
          costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : null,
          error: asString(e.error) || null,
        };
        break;
      }
      default:
        break;
    }
  }

  const last = items.length - 1;
  for (let i = 0; i <= last; i += 1) {
    const item = items[i];
    if (item.kind !== 'thought') {
      continue;
    }
    // Thinking while it is the newest thing and the run is going; folded the moment the next row arrives.
    item.thinking = live && ended == null && i === last;
    const t = thoughtTimes.get(item.id);
    item.durationMs =
      t && !Number.isNaN(t.from) && !Number.isNaN(t.to) ? Math.max(0, t.to - t.from) : null;
  }
  return { items, ended, truncated };
}

/** One helper of the agent: a sub-agent omp started inside the assignment (a `task` call fans out to several), as its `subagent` events fold (LOR-1116). */
export interface HelperView {
  id: string;
  index: number;
  /** omp's name for its kind: `explore`, `task`, `reviewer`. */
  agent: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  description: string | null;
  task: string | null;
  /** What it is doing now, in its own words, else the tool it is on. Null once it ended. */
  doing: string | null;
  toolCount: number | null;
  costUsd: number | null;
  durationMs: number | null;
  /** What it said last, once it ended. */
  result: string | null;
}

const numberOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * The helpers an assignment started, from its events: one per sub-agent id, the last value of each field kept, in the order omp numbered them.
 * An ended helper is not doing anything; a field a later event leaves out keeps its last value, one that says `null` clears it.
 */
export function foldHelpers(events: readonly RunEvent[]): HelperView[] {
  const byId = new Map<string, HelperView & { intent: string | null; tool: string | null }>();
  for (const e of events) {
    if (e.type !== 'subagent') {
      continue;
    }
    const id = asString(e.id);
    if (!id) {
      continue;
    }
    const row =
      byId.get(id) ??
      ({
        id,
        index: byId.size,
        agent: 'task',
        status: 'running',
        description: null,
        task: null,
        doing: null,
        toolCount: null,
        costUsd: null,
        durationMs: null,
        result: null,
        intent: null,
        tool: null,
      } as HelperView & { intent: string | null; tool: string | null });
    byId.set(id, row);
    if (typeof e.index === 'number') {
      row.index = e.index;
    }
    if (asString(e.agent)) {
      row.agent = asString(e.agent);
    }
    const status = asString(e.status);
    if (
      status === 'running' ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'aborted'
    ) {
      row.status = status;
    }
    for (const key of ['description', 'task', 'result'] as const) {
      if (e[key] !== undefined) {
        row[key] = asString(e[key]) || null;
      }
    }
    for (const key of ['intent', 'tool'] as const) {
      if (e[key] !== undefined) {
        row[key] = asString(e[key]) || null;
      }
    }
    for (const key of ['toolCount', 'costUsd', 'durationMs'] as const) {
      if (e[key] !== undefined) {
        row[key] = numberOf(e[key]);
      }
    }
    row.doing = row.status === 'running' ? (row.intent ?? row.tool) : null;
  }
  return [...byId.values()]
    .sort((a, b) => a.index - b.index)
    .map(({ intent: _intent, tool: _tool, ...view }) => view);
}

/** More than this many consecutive quiet tool calls fold into one burst row. Loombox's `TOOL_CALL_BURST_THRESHOLD`. */
export const BURST_THRESHOLD = 5;

export interface BurstItem {
  kind: 'burst';
  id: string;
  calls: ToolItem[];
  /** How many calls of each kind, in order of first appearance. */
  counts: { toolKind: string; count: number }[];
  /** The distinct paths or labels the calls touched, in order. */
  names: string[];
}

export type DisplayItem = TranscriptItem | BurstItem;

const hasDiff = (call: ToolItem) => call.content.some((block) => block.type === 'diff');

/** A call that rests collapsed and may sit inside a burst: finished well, no diff. A failed call, a running one
 * and a diff each stay a row of their own, because each has to be seen. */
const quiet = (item: TranscriptItem): item is ToolItem =>
  item.kind === 'tool' && item.status === 'completed' && !hasDiff(item);

export function callName(call: ToolItem): string {
  return call.locations[0]?.path ?? call.input ?? call.title;
}

/**
 * Folds every run of MORE THAN `BURST_THRESHOLD` consecutive quiet tool calls into one row. Consecutive means
 * literally adjacent: a message, a thought or a failed call between them is a break in the story. The burst
 * id is its first call's, so it keeps its identity while the run at the tail grows.
 */
export function groupBursts(items: readonly TranscriptItem[]): DisplayItem[] {
  const out: DisplayItem[] = [];
  let pending: ToolItem[] = [];
  const flush = () => {
    if (pending.length > BURST_THRESHOLD) {
      const counts: BurstItem['counts'] = [];
      const names: string[] = [];
      for (const call of pending) {
        const entry = counts.find((c) => c.toolKind === call.toolKind);
        if (entry) {
          entry.count += 1;
        } else {
          counts.push({ toolKind: call.toolKind, count: 1 });
        }
        const name = callName(call);
        if (!names.includes(name)) {
          names.push(name);
        }
      }
      out.push({ kind: 'burst', id: `burst:${pending[0].id}`, calls: pending, counts, names });
    } else {
      out.push(...pending);
    }
    pending = [];
  };
  for (const item of items) {
    if (quiet(item)) {
      pending.push(item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

export interface DiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
  oldLine?: number;
  newLine?: number;
}

const splitLines = (text: string) => (text === '' ? [] : text.split('\n'));

/** Above this many cells the line diff is not worth computing in the page: the whole file reads as removed then added. */
const LCS_CELL_LIMIT = 4_000_000;

/** A line diff of the two texts with old and new line numbers. `null` old text is a new file: every line is added. */
export function computeLineDiff(oldText: string | null, newText: string): DiffLine[] {
  const a = oldText == null ? [] : splitLines(oldText);
  const b = splitLines(newText);
  // Trim the shared head and tail first: most edits touch a few lines of a long file.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const lines: DiffLine[] = [];
  for (let i = 0; i < head; i += 1) {
    lines.push({ kind: 'context', text: a[i], oldLine: i + 1, newLine: i + 1 });
  }
  const m = am.length;
  const n = bm.length;
  let oi = head + 1;
  let ni = head + 1;
  const removed = (text: string) => lines.push({ kind: 'removed', text, oldLine: oi++ });
  const added = (text: string) => lines.push({ kind: 'added', text, newLine: ni++ });
  if (m * n > LCS_CELL_LIMIT) {
    am.forEach(removed);
    bm.forEach(added);
  } else {
    const lcs: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        lcs[i][j] =
          am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (am[i] === bm[j]) {
        lines.push({ kind: 'context', text: am[i], oldLine: oi++, newLine: ni++ });
        i += 1;
        j += 1;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
        removed(am[i]);
        i += 1;
      } else {
        added(bm[j]);
        j += 1;
      }
    }
    for (; i < m; i += 1) {
      removed(am[i]);
    }
    for (; j < n; j += 1) {
      added(bm[j]);
    }
  }
  for (let k = a.length - tail; k < a.length; k += 1) {
    lines.push({ kind: 'context', text: a[k], oldLine: oi++, newLine: ni++ });
  }
  return lines;
}

export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'added') {
      added += 1;
    } else if (line.kind === 'removed') {
      removed += 1;
    }
  }
  return { added, removed };
}

/** Context lines kept around a change when a long unchanged stretch is cut out. */
const CONTEXT_LINES = 2;

/** The diff without its long unchanged stretches: each change keeps `CONTEXT_LINES` either side. `gap` rows
 * stand for the cut stretch so a reader sees where lines were skipped. */
export function trimContext(
  lines: readonly DiffLine[],
): (DiffLine | { kind: 'gap'; skipped: number })[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === 'context') {
      return;
    }
    for (
      let k = Math.max(0, index - CONTEXT_LINES);
      k <= Math.min(lines.length - 1, index + CONTEXT_LINES);
      k += 1
    ) {
      keep[k] = true;
    }
  });
  const out: (DiffLine | { kind: 'gap'; skipped: number })[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (skipped > 0) {
        out.push({ kind: 'gap', skipped });
        skipped = 0;
      }
      out.push(line);
    } else {
      skipped += 1;
    }
  });
  if (skipped > 0 && out.length > 0) {
    out.push({ kind: 'gap', skipped });
  }
  return out;
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

export interface RunSummary {
  files: FileChange[];
  added: number;
  removed: number;
  prUrl: string | null;
  costUsd: number | null;
}

const PR_URL = /https?:\/\/[^\s)<>"']+\/pull\/\d+/;

/** The first pull request link in the text, trailing punctuation dropped. */
export function findPrUrl(text: string | null | undefined): string | null {
  const match = text ? PR_URL.exec(text) : null;
  return match ? match[0].replace(/[.,;:]+$/, '') : null;
}

/**
 * The end strip's numbers, derived from what the agent did: the files and +/- lines of every completed call's diffs
 * (a path edited twice is one file with both edits summed), the pull request link (the run record's own first, else
 * the last final message that carries one), and the cost the run ended with. A failed call changed nothing, so its
 * diff is not counted.
 */
export function summarizeRun(
  items: readonly TranscriptItem[],
  ended: RunEndInfo | null,
  runPrUrl?: string | null,
  report?: string | null,
): RunSummary {
  const files: FileChange[] = editsByFile(items).map(({ path, added, removed }) => ({
    path,
    added,
    removed,
  }));
  let prUrl = runPrUrl || null;
  if (!prUrl) {
    for (let i = items.length - 1; i >= 0 && !prUrl; i -= 1) {
      const item = items[i];
      if (item.kind === 'message' && item.final) {
        prUrl = findPrUrl(item.text);
      }
    }
  }
  prUrl = prUrl || findPrUrl(report);
  return {
    files,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    prUrl,
    costUsd: ended?.costUsd ?? null,
  };
}

export function planProgress(entries: readonly PlanEntry[]): { done: number; total: number } {
  return {
    done: entries.filter((entry) => entry.status === 'completed').length,
    total: entries.length,
  };
}

export type DiffBlock = Extract<ContentBlock, { type: 'diff' }>;

export interface EditedFile {
  path: string;
  blocks: DiffBlock[];
  added: number;
  removed: number;
}

/**
 * What the agent's own log recorded of each file it edited: every completed call's diff blocks, grouped by path in the order the
 * files were first touched. The head shows it for "Rivedi le modifiche" when git can no longer read the branch. A failed call changed nothing.
 */
export function editsByFile(items: readonly TranscriptItem[]): EditedFile[] {
  const byPath = new Map<string, EditedFile>();
  for (const item of items) {
    if (item.kind !== 'tool' || item.status === 'failed') {
      continue;
    }
    for (const block of item.content) {
      if (block.type !== 'diff') {
        continue;
      }
      const stats = diffStats(computeLineDiff(block.oldText, block.newText));
      const file = byPath.get(block.path) ?? { path: block.path, blocks: [], added: 0, removed: 0 };
      file.blocks.push(block);
      file.added += stats.added;
      file.removed += stats.removed;
      byPath.set(block.path, file);
    }
  }
  return [...byPath.values()];
}

/** One row of a git patch: a diff line as the transcript draws it, or the hunk header that starts a block of them. */
export type PatchRow = DiffLine | { kind: 'hunk'; text: string };

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * A file's unified patch (`git diff`, what `GET /api/tenant/runs/:id/changes` carries) as rows with their line numbers: the header lines before
 * the first hunk are dropped, a hunk header is one row, `+`, `-` and ` ` lines are added, removed and context, and git's `\ No newline` marker is not a line.
 */
export function parsePatch(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of patch.split('\n')) {
    const header = HUNK.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', text: raw });
      continue;
    }
    if (!inHunk || raw.startsWith('\\')) {
      continue;
    }
    const sign = raw[0];
    const text = raw.slice(1);
    if (sign === '+') {
      rows.push({ kind: 'added', text, newLine });
      newLine += 1;
    } else if (sign === '-') {
      rows.push({ kind: 'removed', text, oldLine });
      oldLine += 1;
    } else if (sign === ' ') {
      rows.push({ kind: 'context', text, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

/**
 * What an assignment ended on, in words a person reads: the report (the record's own while it is listed, else the last final
 * message of the log, else the last message) and, for one that failed, why (the end event's error, else the newest error row).
 * Null when there is nothing to say.
 */
export function reportOf(
  items: readonly TranscriptItem[],
  runReport?: string | null,
): string | null {
  const own = runReport?.trim();
  if (own) {
    return own;
  }
  const messages = items.filter(
    (item): item is Extract<TranscriptItem, { kind: 'message' }> => item.kind === 'message',
  );
  const last = messages.findLast((m) => m.final) ?? messages[messages.length - 1];
  return last?.text.trim() || null;
}

export function failureOf(
  items: readonly TranscriptItem[],
  ended: RunEndInfo | null,
): string | null {
  if (ended?.error) {
    return ended.error;
  }
  const notices = items.filter(
    (item): item is Extract<TranscriptItem, { kind: 'notice' }> =>
      item.kind === 'notice' && item.severity === 'error',
  );
  return notices[notices.length - 1]?.text || null;
}

/** The first paragraph of a text, for a card that gives the gist and lets the log carry the rest. */
export function firstParagraph(text: string): string {
  return text.split(/\n\s*\n/)[0]?.trim() ?? '';
}
