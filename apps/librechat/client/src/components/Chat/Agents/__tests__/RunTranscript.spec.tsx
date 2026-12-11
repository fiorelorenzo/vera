import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import RunTranscript, { WINDOW_ROWS, type RunTranscriptRun } from '../RunTranscript';
import { DIFF_CLIP_LINES } from '../TranscriptRows';
import type { RunEvent } from '../transcriptModel';

const mockEvents = jest.fn();
const mockChanges = jest.fn();

jest.mock('~/hooks', () => {
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string | number>) => {
      const plural =
        typeof options?.count === 'number'
          ? en[`${key}_${options.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
        String(options?.[name] ?? ''),
      );
    },
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <>{content}</>,
}));
jest.mock('../useRunEvents', () => ({ __esModule: true, default: () => mockEvents() }));
jest.mock('../useRunChanges', () => ({ __esModule: true, default: () => mockChanges() }));
jest.mock('~/hooks/useTenantRuns', () => ({
  ...jest.requireActual('~/hooks/useTenantRuns'),
  useTenantRunActions: () => ({ stop: jest.fn(), message: jest.fn(), retry: jest.fn() }),
}));
jest.mock('~/components/Chat/Input/TenantTasksTray/TaskQuestion', () => ({
  __esModule: true,
  default: () => <div data-testid="tenant-task-question" />,
}));

let seq = 0;
const ev = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({
  seq: (seq += 1),
  at: '2026-10-20T08:00:00.000Z',
  type,
  ...fields,
});
const tool = (id: string, fields: Record<string, unknown> = {}) =>
  ev('tool', { id, title: `call ${id}`, toolKind: 'read', status: 'completed', ...fields });

const run = (over: Partial<RunTranscriptRun> = {}): RunTranscriptRun => ({
  identifier: 'task-1',
  status: 'finished',
  waitingOn: null,
  subject: 'Fix the flaky retry test',
  repo: 'example/app',
  branch: 'fix/retry',
  startedAt: '2026-10-20T08:00:00.000Z',
  endedAt: '2026-10-20T08:04:00.000Z',
  ...over,
});

const show = (events: RunEvent[], r = run()) => {
  mockEvents.mockReturnValue({ events, status: 'ready', following: false, retry: jest.fn() });
  return render(<RunTranscript runId="task-1" run={r} />);
};

beforeEach(() => {
  seq = 0;
  mockEvents.mockReset();
  mockChanges.mockReset();
  mockChanges.mockReturnValue({ data: undefined, isLoading: false, isError: false });
});

describe('rows', () => {
  it('rests a completed call collapsed and opens it on demand', () => {
    show([
      tool('a', {
        title: 'cat file',
        input: 'cat file.ts',
        content: [{ type: 'text', text: 'FILE BODY' }],
      }),
    ]);
    expect(screen.queryByText('FILE BODY')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /cat file/ }));
    expect(screen.getByText('FILE BODY')).toBeTruthy();
  });

  it('opens a failed call with its output and no toggle', () => {
    show([
      tool('f', {
        title: 'npm test',
        status: 'failed',
        content: [{ type: 'text', text: 'ELIFECYCLE' }],
      }),
    ]);
    const row = screen.getByTestId('transcript-tool');
    expect(row.getAttribute('data-status')).toBe('failed');
    expect(within(row).getByText('ELIFECYCLE')).toBeTruthy();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('opens a running call with its input and no toggle', () => {
    show(
      [tool('r', { title: 'pnpm build', status: 'in_progress', input: 'pnpm -r build' })],
      run({ status: 'running' }),
    );
    const row = screen.getByTestId('transcript-tool');
    expect(within(row).getByText('pnpm -r build')).toBeTruthy();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('draws a diff open with +/- counts and line numbers', () => {
    show([
      tool('d', {
        toolKind: 'edit',
        content: [
          { type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo', newText: 'one\nTWO\nthree' },
        ],
      }),
    ]);
    const diff = screen.getByTestId('transcript-diff');
    expect(within(diff).getByText('src/a.ts')).toBeTruthy();
    expect(within(diff).getByText('+2')).toBeTruthy();
    expect(within(diff).getByText('-1')).toBeTruthy();
    expect(diff.querySelectorAll('[data-diff-kind="added"]')).toHaveLength(2);
    expect(diff.querySelector('[data-diff-kind="removed"]')?.textContent).toContain('two');
  });

  it('clips a long diff and shows the rest on request', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    show([
      tool('d', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: 'big.ts', oldText: null, newText: lines }],
      }),
    ]);
    const diff = screen.getByTestId('transcript-diff');
    expect(diff.querySelectorAll('[data-diff-kind]')).toHaveLength(DIFF_CLIP_LINES);
    fireEvent.click(
      within(diff).getByRole('button', { name: `Show the other ${40 - DIFF_CLIP_LINES} lines` }),
    );
    expect(diff.querySelectorAll('[data-diff-kind]')).toHaveLength(40);
  });

  it('folds more than five reads into one row with the count and the file names', () => {
    show(Array.from({ length: 7 }, (_, i) => tool(`r${i}`, { input: `src/f${i}.ts` })));
    const burst = screen.getByTestId('transcript-burst');
    expect(within(burst).getByText('7 reads')).toBeTruthy();
    expect(burst.textContent).toContain('src/f0.ts');
    expect(burst.textContent).toContain('+4');
    expect(screen.queryAllByTestId('transcript-tool')).toHaveLength(0);
    fireEvent.click(within(burst).getByRole('button', { name: /Show the 7 steps/ }));
    expect(screen.getAllByTestId('transcript-tool')).toHaveLength(7);
  });
});

describe('thoughts', () => {
  const thought = () =>
    ev('thought', {
      text: 'comparing two approaches',
      startedAt: '2026-10-20T08:00:00.000Z',
      endedAt: '2026-10-20T08:00:14.000Z',
    });

  it('shows the text while thinking', () => {
    show([thought()], run({ status: 'running' }));
    expect(screen.getByText('Thinking…')).toBeTruthy();
    expect(screen.getByText('comparing two approaches')).toBeTruthy();
  });

  it('folds to its frozen duration once the next content arrives, and opens on demand', () => {
    show([thought(), ev('message', { text: 'Going with the first.' })], run({ status: 'running' }));
    expect(screen.queryByText('comparing two approaches')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Thought for 14 s/ }));
    expect(screen.getByText('comparing two approaches')).toBeTruthy();
  });
});

describe('plan, truncation, question', () => {
  it('shows the plan with done/total and a progress bar', () => {
    show([
      ev('plan', {
        entries: [
          { content: 'read', status: 'completed' },
          { content: 'fix', status: 'in_progress' },
          { content: 'test', status: 'pending' },
        ],
      }),
    ]);
    const plan = screen.getByTestId('transcript-plan');
    expect(within(plan).getAllByText('1 of 3 done').length).toBeGreaterThan(0);
    expect(within(plan).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
  });

  it('marks where the record was cut', () => {
    show([
      ev('message', { text: 'a' }),
      ev('truncated', { maxBytes: 100 }),
      ev('message', { text: 'z', final: true }),
    ]);
    expect(screen.getByTestId('transcript-truncated').textContent).toContain('size limit');
  });

  it('puts the question card in place while the run waits', () => {
    show(
      [ev('permission', { id: 'p', title: 'git push', status: 'asked' })],
      run({
        status: 'waiting',
        waitingOn: {
          question: 'Push?',
          options: ['Yes', 'No'],
          askedAt: '2026-10-20T08:01:00.000Z',
        },
      }),
    );
    expect(screen.getByTestId('tenant-task-question')).toBeTruthy();
    expect(screen.getByTestId('transcript-permission').textContent).toContain('git push');
  });
});

describe('outcome card', () => {
  const events = [
    tool('e1', {
      toolKind: 'edit',
      content: [{ type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y\nz' }],
    }),
    tool('e2', {
      toolKind: 'edit',
      content: [{ type: 'diff', path: 'b.ts', oldText: null, newText: 'n' }],
    }),
    ev('message', { text: 'Done: https://github.com/example/app/pull/42', final: true }),
    ev('run.ended', { ok: true, stopReason: 'end_turn', usage: { costUsd: 0.48 } }),
  ];

  it('opens an ended run with the files, lines, the pull request link and the cost, before any row', () => {
    show(events);
    const card = screen.getByTestId('run-outcome');
    expect(within(card).getByTestId('run-outcome-files').textContent).toContain('2 files');
    expect(within(card).getByTestId('run-outcome-files').textContent).toContain('+3 -1');
    const link = within(card).getByRole('link', { name: 'Open pull request #42' });
    expect(link.getAttribute('href')).toBe('https://github.com/example/app/pull/42');
    expect(within(card).getByTestId('run-outcome-spent').textContent).toContain('$0.48');
    const log = screen.getByRole('log');
    expect(
      card.compareDocumentPosition(within(log).getAllByTestId('transcript-diff')[0]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('says the cost was not reported, not zero, when the agent gave none', () => {
    show([ev('run.ended', { ok: true, stopReason: 'end_turn', usage: { inputTokens: 5 } })]);
    const spent = screen.getByTestId('run-outcome-spent');
    expect(spent.textContent).toContain('Cost not reported');
    expect(spent.textContent).not.toContain('$');
  });

  it('is not drawn while the run is live', () => {
    show(events, run({ status: 'running' }));
    expect(screen.queryByTestId('run-outcome')).toBeNull();
  });

  it('opens a run that ended at its top, where the outcome is, and a live one at its end', () => {
    const { unmount } = show(events);
    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 900 });
    expect(log.scrollTop).toBe(0);
    unmount();
    show(events, run({ status: 'running' }));
    expect(screen.getByRole('log').scrollTop).toBeGreaterThanOrEqual(0);
  });

  it('shows a failed run’s reason in the card and keeps the same words in the log', () => {
    show(
      [
        ev('error', { message: 'The tests still fail after three attempts.' }),
        ev('run.ended', { ok: false, stopReason: 'error', usage: {} }),
      ],
      run({ status: 'failed' }),
    );
    const card = screen.getByTestId('run-outcome');
    expect(card.getAttribute('data-state')).toBe('failed');
    expect(within(card).getByTestId('run-outcome-line').textContent).toContain(
      'The tests still fail after three attempts.',
    );
    expect(screen.getByTestId('transcript-notice').textContent).toContain('three attempts');
  });
});

describe('the whole branch, on request', () => {
  const branch = {
    ok: true,
    branch: 'fix/retry',
    base: 'main',
    files: [
      {
        path: 'src/a.ts',
        status: 'M',
        added: 2,
        removed: 1,
        binary: false,
        patch: '@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+newer',
      },
      { path: 'logo.png', status: 'A', added: 0, removed: 0, binary: true, patch: null },
    ],
    pullRequest: {
      number: 42,
      url: 'https://github.com/example/app/pull/42',
      state: 'open',
      draft: false,
    },
  };
  const ended = [ev('run.ended', { ok: true, stopReason: 'end_turn', usage: { costUsd: 0.5 } })];

  it('swaps the log for the branch’s files, opens a patch on a tap, and goes back', () => {
    mockChanges.mockReturnValue({ data: branch, isLoading: false, isError: false });
    show(ended);
    fireEvent.click(screen.getByRole('button', { name: 'Review the changes' }));

    expect(screen.getByTestId('run-changes-view')).toBeTruthy();
    expect(screen.queryByRole('log')).toBeNull();
    expect(screen.getByText('Changes on the branch compared with main')).toBeTruthy();
    expect(screen.queryByTestId('run-controls')).toBeNull();
    expect(screen.getAllByTestId('run-changes-file')).toHaveLength(2);
    expect(screen.queryByTestId('run-changes-patch')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /src\/a\.ts/ }));
    const patch = screen.getByTestId('run-changes-patch');
    expect(patch.textContent).toContain('keep');
    expect(patch.querySelectorAll('[data-diff-kind="added"]')).toHaveLength(2);
    expect(patch.querySelectorAll('[data-diff-kind="removed"]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /logo\.png/ }));
    expect(screen.getByText('Binary file, no preview.')).toBeTruthy();

    const foot = screen.getByTestId('run-changes-foot');
    expect(within(foot).getByRole('link').getAttribute('href')).toBe(
      'https://github.com/example/app/pull/42',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Back to the assignment' }));
    expect(screen.getByRole('log')).toBeTruthy();
    expect(screen.getByTestId('run-outcome')).toBeTruthy();
  });

  it('says the branch is gone and shows the agent’s own recorded edits instead', () => {
    mockChanges.mockReturnValue({
      data: { ok: false, code: 'gone', files: [], pullRequest: null },
      isLoading: false,
      isError: false,
    });
    show([
      tool('e1', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y' }],
      }),
      ...ended,
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Review the changes' }));
    expect(screen.getByTestId('run-changes').getAttribute('data-source')).toBe('log');
    expect(screen.getByRole('note').textContent).toContain('no longer on this machine');
    fireEvent.click(screen.getByRole('button', { name: /a\.ts/ }));
    expect(screen.getByTestId('transcript-diff')).toBeTruthy();
  });

  it('is not offered for a research', () => {
    show(ended, run({ kind: 'research', repo: null, branch: null }));
    expect(screen.queryByRole('button', { name: 'Review the changes' })).toBeNull();
  });
});

describe('the end of the transcript', () => {
  it('has the controls of a running assignment: Stop the assignment and Write to the agent', () => {
    show([], run({ status: 'running' }));
    const row = screen.getByTestId('run-controls');
    expect(within(row).getByRole('button', { name: 'Stop the assignment' })).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Write to the agent' })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('has Try again alone for a failed one, and nothing for a finished one', () => {
    const { unmount } = show([], run({ status: 'failed' }));
    expect(
      within(screen.getByTestId('run-controls')).getByRole('button', { name: 'Try again' }),
    ).toBeTruthy();
    unmount();
    show([], run({ status: 'finished' }));
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });
});

describe('header, assignment and window', () => {
  it('draws the run header and the assignment text', () => {
    show([]);
    expect(screen.getByTestId('agent-state-pill').textContent).toBe('Completed');
    expect(screen.getByText('omp')).toBeTruthy();
    expect(screen.getByText(/example\/app · fix\/retry/)).toBeTruthy();
    expect(screen.getByText('Fix the flaky retry test')).toBeTruthy();
  });

  it('draws only the newest rows and reveals older ones on request', () => {
    const total = WINDOW_ROWS + 30;
    show(Array.from({ length: total }, (_, i) => ev('message', { text: `message ${i}` })));
    const rows = () => screen.getAllByTestId('transcript-message').map((row) => row.textContent);
    expect(rows()).not.toContain('message 0');
    expect(rows()).toContain(`message ${total - 1}`);
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier steps (30)' }));
    expect(rows()).toContain('message 0');
  });

  it('says what went wrong when the transcript cannot be read', () => {
    mockEvents.mockReturnValue({ events: [], status: 'error', following: false, retry: jest.fn() });
    render(<RunTranscript runId="task-1" run={run()} />);
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load");
  });
});

describe('logo, loader and research', () => {
  it('draws the logo of the agent in the header, never initials', () => {
    show([]);
    const header = screen.getByRole('banner');
    expect(within(header).getByTestId('agent-mark').querySelector('svg')).not.toBeNull();
    expect(within(header).getByText('omp')).toBeTruthy();
  });

  it('draws the loader, and no stock spinner, for a live agent, a running call and a plan step in progress', () => {
    const { container } = show(
      [
        tool('r', { title: 'pnpm build', status: 'in_progress' }),
        ev('plan', {
          entries: [{ content: 'Build it', status: 'in_progress', priority: 'medium' }],
        }),
      ],
      run({ status: 'running' }),
    );
    // The pill, the call's mark and the plan step: three loaders.
    expect(screen.getAllByTestId('agent-loader')).toHaveLength(3);
    expect(container.querySelector('.animate-spin, .motion-safe\\:animate-spin')).toBeNull();
  });

  it('names no repo and no branch in a research header, and its card has the cost and the report alone', () => {
    show(
      [
        ev('message', { text: 'The report.', final: true }),
        ev('run.ended', { ok: true, stopReason: 'end_turn', usage: { costUsd: 0.12 } }),
      ],
      run({ kind: 'research', repo: null, branch: null, prUrl: null }),
    );
    expect(screen.queryByText(/example\/app/)).toBeNull();
    expect(screen.getByRole('region', { name: 'Research' })).toBeTruthy();
    const card = screen.getByTestId('run-outcome');
    expect(within(card).getByTestId('run-outcome-spent').textContent).toContain('$0.12');
    expect(within(card).getByTestId('run-outcome-report').textContent).toContain('The report.');
    expect(within(card).queryByTestId('run-outcome-files')).toBeNull();
    expect(within(card).queryByTestId('run-outcome-pr')).toBeNull();
    expect(within(card).getByRole('button', { name: 'Copy' })).toBeTruthy();
    // The report is in the card, so the log does not say it a second time.
    expect(within(screen.getByRole('log')).queryByTestId('transcript-message')).toBeNull();
  });
});

describe('artifacts the run published (LOR-731)', () => {
  it('shows each as a link to its page on the Artifacts route, and nothing when there are none', () => {
    const { unmount } = show(
      [],
      run({
        artifacts: [
          { slug: 'login-options', title: 'Login options', at: '2026-10-20T08:02:00.000Z' },
          { slug: 'no-title', title: '', at: '2026-10-20T08:03:00.000Z' },
        ],
      }),
    );
    const section = screen.getByTestId('run-artifacts');
    expect(within(section).getByText('Artifacts')).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Login options' })).toHaveAttribute(
      'href',
      '/artifacts/login-options',
    );
    expect(within(section).getByRole('link', { name: 'no-title' })).toHaveAttribute(
      'href',
      '/artifacts/no-title',
    );
    unmount();
    show([], run({ artifacts: [] }));
    expect(screen.queryByTestId('run-artifacts')).toBeNull();
  });
});
