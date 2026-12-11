import {
  BURST_THRESHOLD,
  computeLineDiff,
  diffStats,
  editsByFile,
  failureOf,
  findPrUrl,
  firstParagraph,
  foldTranscript,
  groupBursts,
  parsePatch,
  planProgress,
  reportOf,
  summarizeRun,
  trimContext,
  type RunEvent,
  type ToolItem,
  type TranscriptItem,
} from '../transcriptModel';

let seq = 0;
const ev = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({
  seq: (seq += 1),
  at: '2026-10-20T08:00:00.000Z',
  type,
  ...fields,
});
const tool = (id: string, fields: Record<string, unknown> = {}) =>
  ev('tool', { id, title: `call ${id}`, toolKind: 'read', status: 'completed', ...fields });
const fold = (events: RunEvent[], live = false) => foldTranscript(events, { live });
const toolsOf = (events: RunEvent[]) =>
  fold(events).items.filter((item): item is ToolItem => item.kind === 'tool');

beforeEach(() => {
  seq = 0;
});

describe('foldTranscript: tool calls', () => {
  it('folds every event of one call into one row, the later fields winning', () => {
    const calls = toolsOf([
      tool('a', { status: 'in_progress', input: 'ls' }),
      ev('tool', { id: 'a', status: 'completed', content: [{ type: 'text', text: 'done' }] }),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 'completed', input: 'ls', title: 'call a' });
    expect(calls[0].content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('keeps the content of an earlier event when a later one carries none, and reads an old `output`', () => {
    const [kept] = toolsOf([
      tool('a', { content: [{ type: 'text', text: 'first' }] }),
      ev('tool', { id: 'a', status: 'completed', output: null }),
    ]);
    expect(kept.content).toEqual([{ type: 'text', text: 'first' }]);
    const [old] = toolsOf([tool('b', { output: 'clipped output' })]);
    expect(old.content).toEqual([{ type: 'text', text: 'clipped output' }]);
  });
});

describe('foldTranscript: thoughts', () => {
  const thought = ev('thought', {
    text: 'weighing the options',
    startedAt: '2026-10-20T08:00:00.000Z',
    endedAt: '2026-10-20T08:00:14.000Z',
  });

  it('is open while it is the newest row of a live run', () => {
    const { items } = fold([thought], true);
    expect(items[0]).toMatchObject({ kind: 'thought', thinking: true });
  });

  it('folds with a frozen duration as soon as the next content arrives', () => {
    const { items } = fold([thought, ev('message', { text: 'on it', final: false })], true);
    expect(items[0]).toMatchObject({ kind: 'thought', thinking: false, durationMs: 14_000 });
  });

  it('is never open once the run is not live, and has no duration without times', () => {
    expect(fold([thought], false).items[0]).toMatchObject({ thinking: false });
    const bare = fold([ev('thought', { text: 'x' })]).items[0];
    expect(bare).toMatchObject({ durationMs: null });
  });
});

describe('foldTranscript: plan, permissions, truncation, end', () => {
  it('replaces the plan whole, in the place of the first one', () => {
    const { items } = fold([
      ev('plan', {
        entries: [
          { content: 'a', status: 'pending' },
          { content: 'b', status: 'pending' },
        ],
      }),
      ev('message', { text: 'working' }),
      ev('plan', {
        entries: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'in_progress' },
        ],
      }),
    ]);
    const plan = items[0];
    expect(items.filter((item) => item.kind === 'plan')).toHaveLength(1);
    if (plan.kind !== 'plan') {
      throw new Error('the plan is the first row');
    }
    expect(planProgress(plan.entries)).toEqual({ done: 1, total: 2 });
  });

  it('folds a permission by id: asked, then answered', () => {
    const { items } = fold([
      ev('permission', { id: 'p1', title: 'git push', status: 'asked' }),
      ev('permission', { id: 'p1', title: 'git push', status: 'answered', outcome: 'allowed' }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'permission', status: 'answered', outcome: 'allowed' });
  });

  it('marks the point where the file was cut and keeps what follows it', () => {
    const out = fold([
      ev('message', { text: 'before' }),
      ev('truncated', { maxBytes: 8_388_608 }),
      ev('message', { text: 'the end', final: true }),
    ]);
    expect(out.truncated).toBe(true);
    expect(out.items.map((i) => i.kind)).toEqual(['message', 'truncated', 'message']);
  });

  it('reads the cost from run.ended.usage', () => {
    const { ended } = fold([
      ev('run.ended', {
        ok: true,
        stopReason: 'end_turn',
        durationMs: 9000,
        usage: { costUsd: 0.42 },
      }),
    ]);
    expect(ended).toMatchObject({ ok: true, costUsd: 0.42, durationMs: 9000 });
  });
});

describe('groupBursts', () => {
  const reads = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => tool(`r${from + i}`, { input: `src/f${from + i}.ts` }));

  it('leaves five consecutive calls alone and folds six', () => {
    expect(BURST_THRESHOLD).toBe(5);
    expect(groupBursts(fold(reads(5)).items).map((i) => i.kind)).toEqual(Array(5).fill('tool'));
    const six = groupBursts(fold(reads(6)).items);
    expect(six).toHaveLength(1);
    expect(six[0]).toMatchObject({ kind: 'burst', counts: [{ toolKind: 'read', count: 6 }] });
  });

  it('counts by kind and lists the distinct names', () => {
    const events = [
      ...reads(4),
      tool('s', { toolKind: 'search', input: 'grep foo' }),
      tool('e', { toolKind: 'execute', input: 'ls' }),
      tool('dup', { input: 'src/f0.ts' }),
    ];
    const [burst] = groupBursts(fold(events).items);
    expect(burst).toMatchObject({ kind: 'burst' });
    const b = burst as { counts: unknown; names: string[] };
    expect(b.counts).toEqual([
      { toolKind: 'read', count: 5 },
      { toolKind: 'search', count: 1 },
      { toolKind: 'execute', count: 1 },
    ]);
    expect(b.names).toHaveLength(6);
  });

  it('is broken by a message, and a failed call, a running call or a diff stays its own row', () => {
    const events = [
      ...reads(3),
      ev('message', { text: 'hm' }),
      ...reads(3, 3),
      tool('bad', { status: 'failed' }),
      ...reads(3, 6),
    ];
    expect(groupBursts(fold(events).items).some((i) => i.kind === 'burst')).toBe(false);
    const run = [
      ...reads(4),
      tool('diff', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y' }],
      }),
      ...reads(4, 4),
      tool('live', { status: 'in_progress' }),
      ...reads(6, 8),
    ];
    const grouped = groupBursts(fold(run).items);
    expect(grouped.filter((i) => i.kind === 'burst')).toHaveLength(1);
    expect(grouped.some((i) => i.kind === 'tool' && i.id === 'diff')).toBe(true);
    expect(grouped.some((i) => i.kind === 'tool' && i.id === 'live')).toBe(true);
  });

  it('keeps its id while the tail run grows', () => {
    const a = groupBursts(fold(reads(6)).items)[0];
    const b = groupBursts(fold(reads(9)).items)[0];
    expect(a.id).toBe(b.id);
  });
});

describe('line diff', () => {
  it('numbers old and new lines and counts +/-', () => {
    const lines = computeLineDiff('a\nb\nc', 'a\nB\nc\nd');
    expect(lines).toEqual([
      { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'removed', text: 'b', oldLine: 2 },
      { kind: 'added', text: 'B', newLine: 2 },
      { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
      { kind: 'added', text: 'd', newLine: 4 },
    ]);
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 });
  });

  it('draws a new file as all added, and an unchanged file as no change', () => {
    expect(diffStats(computeLineDiff(null, 'x\ny'))).toEqual({ added: 2, removed: 0 });
    expect(diffStats(computeLineDiff('x', 'x'))).toEqual({ added: 0, removed: 0 });
  });

  it('cuts long unchanged stretches down to two lines of context', () => {
    const old = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n');
    const next = old.replace('l15', 'CHANGED');
    const rows = trimContext(computeLineDiff(old, next));
    expect(rows.filter((r) => r.kind === 'gap')).toHaveLength(2);
    expect(rows.filter((r) => r.kind !== 'gap')).toHaveLength(6);
  });
});

describe('summarizeRun', () => {
  const edit = (
    id: string,
    path: string,
    oldText: string | null,
    newText: string,
    status = 'completed',
  ) => tool(id, { toolKind: 'edit', status, content: [{ type: 'diff', path, oldText, newText }] });

  it('adds files and +/- lines of completed diffs, a path edited twice being one file', () => {
    const { items, ended } = fold([
      edit('1', 'a.ts', 'x\ny', 'x\ny\nz'),
      edit('2', 'a.ts', 'q', 'r'),
      edit('3', 'b.ts', null, '1\n2\n3'),
      edit('4', 'c.ts', 'old', 'new', 'failed'),
    ]);
    const summary = summarizeRun(items, ended);
    expect(summary.files).toEqual([
      { path: 'a.ts', added: 2, removed: 1 },
      { path: 'b.ts', added: 3, removed: 0 },
    ]);
    expect(summary).toMatchObject({ added: 5, removed: 1, prUrl: null, costUsd: null });
  });

  it('takes the PR from the run record first, then the last final message, then the report', () => {
    const { items, ended } = fold([
      ev('message', { text: 'draft https://github.com/o/r/pull/1', final: false }),
      ev('message', { text: 'Opened https://github.com/o/r/pull/2.', final: true }),
    ]);
    expect(summarizeRun(items, ended).prUrl).toBe('https://github.com/o/r/pull/2');
    expect(summarizeRun(items, ended, 'https://github.com/o/r/pull/9').prUrl).toBe(
      'https://github.com/o/r/pull/9',
    );
    expect(summarizeRun([], null, null, 'see https://github.com/o/r/pull/3').prUrl).toBe(
      'https://github.com/o/r/pull/3',
    );
  });

  it('takes the cost from run.ended.usage', () => {
    const { items, ended } = fold([
      ev('usage', { costUsd: 0.1 }),
      ev('run.ended', { ok: true, usage: { costUsd: 0.5 } }),
    ]);
    expect(summarizeRun(items, ended).costUsd).toBe(0.5);
  });

  it('finds a pull request link without its trailing punctuation', () => {
    expect(findPrUrl('PR: https://github.com/o/r/pull/12).')).toBe(
      'https://github.com/o/r/pull/12',
    );
    expect(findPrUrl('no link')).toBeNull();
  });
});

describe('parsePatch: a file’s git patch as rows with line numbers', () => {
  const patch = [
    'diff --git a/a.ts b/a.ts',
    'index 1..2 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -10,3 +10,4 @@ function f() {',
    ' keep',
    '-old',
    '+new',
    '+newer',
    ' tail',
    '\\ No newline at end of file',
    '@@ -40,1 +41,1 @@',
    '-a',
    '+b',
  ].join('\n');

  it('drops the header, keeps each hunk header, and numbers the lines from the hunk', () => {
    const rows = parsePatch(patch);
    expect(rows.map((r) => r.kind)).toEqual([
      'hunk',
      'context',
      'removed',
      'added',
      'added',
      'context',
      'hunk',
      'removed',
      'added',
    ]);
    expect(rows[1]).toEqual({ kind: 'context', text: 'keep', oldLine: 10, newLine: 10 });
    expect(rows[2]).toEqual({ kind: 'removed', text: 'old', oldLine: 11 });
    expect(rows[3]).toEqual({ kind: 'added', text: 'new', newLine: 11 });
    expect(rows[4]).toEqual({ kind: 'added', text: 'newer', newLine: 12 });
    expect(rows[5]).toEqual({ kind: 'context', text: 'tail', oldLine: 12, newLine: 13 });
    // The second hunk restarts the count; git's "No newline" marker is not a line.
    expect(rows[7]).toEqual({ kind: 'removed', text: 'a', oldLine: 40 });
    expect(rows[8]).toEqual({ kind: 'added', text: 'b', newLine: 41 });
  });

  it('keeps a line that starts like a header inside a hunk as a line', () => {
    const rows = parsePatch('@@ -1,1 +1,1 @@\n---- not a header\n+++ also not');
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'removed', 'added']);
  });

  it('reads an empty or header-only patch as no rows', () => {
    expect(parsePatch('')).toEqual([]);
    expect(parsePatch('diff --git a/x b/x\nBinary files differ')).toEqual([]);
  });
});

describe('what an assignment ended on', () => {
  const message = (text: string, final: boolean): TranscriptItem => ({
    kind: 'message',
    id: `m-${text}`,
    text,
    final,
  });
  const notice = (text: string): TranscriptItem => ({
    kind: 'notice',
    id: `n-${text}`,
    severity: 'error',
    text,
  });

  it('takes the record’s own report first, then the last final message, then the last message', () => {
    const items = [
      message('first', true),
      message('later', false),
      message('last final', true),
      message('after', false),
    ];
    expect(reportOf(items, '  from the record  ')).toBe('from the record');
    expect(reportOf(items, null)).toBe('last final');
    expect(reportOf([message('only', false), message('second', false)], '   ')).toBe('second');
    expect(reportOf([], null)).toBeNull();
  });

  it('says why a run failed: the end event’s error first, else the newest error row', () => {
    const ended = {
      ok: false,
      stopReason: 'error',
      durationMs: null,
      costUsd: null,
      error: 'out of tokens',
    };
    expect(failureOf([notice('older'), notice('newer')], ended)).toBe('out of tokens');
    expect(failureOf([notice('older'), notice('newer')], { ...ended, error: null })).toBe('newer');
    expect(failureOf([message('hi', true)], null)).toBeNull();
  });

  it('keeps the first paragraph of a report', () => {
    expect(firstParagraph('The gist.\nStill the gist.\n\nDetails.')).toBe(
      'The gist.\nStill the gist.',
    );
    expect(firstParagraph('')).toBe('');
  });
});

describe('editsByFile: what the agent’s log recorded of each file', () => {
  const edit = (
    path: string,
    oldText: string | null,
    newText: string,
    status = 'completed',
  ): TranscriptItem => ({
    kind: 'tool',
    id: `${path}-${newText}`,
    title: 'edit',
    toolKind: 'edit',
    status: status as 'completed',
    input: null,
    content: [{ type: 'diff', path, oldText, newText }],
    locations: [],
  });

  it('groups the diffs by path in the order the files were first touched, summing each file’s lines', () => {
    const files = editsByFile([
      edit('a.ts', 'x', 'y\nz'),
      edit('b.ts', null, 'n'),
      edit('a.ts', 'y', 'w'),
    ]);
    expect(files.map((f) => [f.path, f.blocks.length, f.added, f.removed])).toEqual([
      ['a.ts', 2, 3, 2],
      ['b.ts', 1, 1, 0],
    ]);
  });

  it('leaves out a call that failed, which changed nothing', () => {
    expect(editsByFile([edit('a.ts', 'x', 'y', 'failed')])).toEqual([]);
  });
});
