import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RunOutcome, { pullRequestOf } from '../RunOutcome';
import type { RunChanges } from '../useRunChanges';
import type { RunSummary } from '../transcriptModel';

let mockLocale: 'en' | 'it' = 'en';

jest.mock('~/hooks', () => ({
  useLocalize: () => {
    const table = jest.requireActual(`~/locales/${mockLocale}/translation.json`) as Record<
      string,
      string
    >;
    return (key: string, options?: Record<string, string>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => options?.[name] ?? '');
  },
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div>,
}));

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  files: [{ path: 'src/a.ts', added: 3, removed: 1 }],
  added: 3,
  removed: 1,
  prUrl: null,
  costUsd: 1.2,
  ...over,
});

const changes = (over: Partial<RunChanges> = {}): RunChanges => ({
  ok: true,
  branch: 'fix/login',
  base: 'main',
  files: [
    { path: 'src/a.ts', status: 'M', added: 20, removed: 5, binary: false, patch: '@@' },
    { path: 'src/b.ts', status: 'A', added: 4, removed: 3, binary: false, patch: '@@' },
  ],
  pullRequest: null,
  ...over,
});

const run = (over = {}) => ({
  status: 'finished' as const,
  kind: 'task' as const,
  startedAt: '2026-12-01T10:00:00.000Z',
  endedAt: '2026-12-01T10:04:00.000Z',
  prUrl: null,
  ...over,
});

const show = (props: Partial<React.ComponentProps<typeof RunOutcome>> = {}) => {
  const onReview = jest.fn();
  const onContinue = jest.fn();
  render(
    <RunOutcome
      run={run()}
      summary={summary()}
      report={'The timeout now reads from the config.\n\nTests pass.'}
      failure={null}
      ended={null}
      changes={changes()}
      onReview={onReview}
      onContinue={onContinue}
      {...props}
    />,
  );
  return { onReview, onContinue };
};

beforeEach(() => {
  mockLocale = 'en';
});

describe('a finished code assignment', () => {
  it('opens with how it went, how long and what it cost, the agent’s own first paragraph, and the branch’s files', () => {
    show();
    const card = screen.getByTestId('run-outcome');
    expect(card).toHaveAttribute('data-state', 'finished');
    expect(screen.getByTestId('run-outcome-state')).toHaveTextContent('Completed');
    expect(screen.getByTestId('run-outcome-state').className).toContain('text-status-success');
    expect(screen.getByTestId('run-outcome-spent')).toHaveTextContent('4 min · $1.20');
    expect(screen.getByTestId('run-outcome-line')).toHaveTextContent(
      'The timeout now reads from the config.',
    );
    expect(screen.getByTestId('run-outcome-line')).not.toHaveTextContent('Tests pass.');
    // The branch's own counts win over the agent's recorded edits (20 + 4 added, 5 + 3 removed, two files).
    expect(screen.getByTestId('run-outcome-files')).toHaveTextContent('2 files');
    expect(screen.getByTestId('run-outcome-files')).toHaveTextContent('+24 -8');
  });

  it('shows a merged pull request as merged, with its number and a link that opens it', () => {
    show({
      changes: changes({
        pullRequest: {
          number: 214,
          url: 'https://github.com/acme/app/pull/214',
          state: 'merged',
          draft: false,
        },
      }),
    });
    const row = screen.getByTestId('run-outcome-pr');
    expect(row).toHaveTextContent('PR #214');
    expect(within(row).getByTestId('run-outcome-pr-state')).toHaveTextContent('Merged');
    expect(within(row).getByTestId('run-outcome-pr-state').dataset.tone).toBe('success');
    const link = within(row).getByRole('link', { name: /#214/ });
    expect(link).toHaveAttribute('href', 'https://github.com/acme/app/pull/214');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(link).toHaveTextContent('Open the PR');
  });

  it('shows an open pull request as open, a draft as a draft and a closed one as closed, each with its own icon', () => {
    const icons: string[] = [];
    for (const [state, draft, word] of [
      ['open', false, 'Open'],
      ['open', true, 'Draft'],
      ['closed', false, 'Closed'],
    ] as const) {
      const { unmount } = render(
        <RunOutcome
          run={run()}
          summary={summary()}
          report={null}
          failure={null}
          ended={null}
          changes={changes({
            pullRequest: { number: 5, url: 'https://github.com/acme/app/pull/5', state, draft },
          })}
          onReview={jest.fn()}
          onContinue={jest.fn()}
        />,
      );
      const chips = screen.getAllByTestId('run-outcome-pr-state');
      const chip = chips[chips.length - 1];
      expect(chip).toHaveTextContent(word);
      icons.push(chip.querySelector('svg')?.getAttribute('class') ?? '');
      unmount();
    }
    expect(new Set(icons).size).toBe(3);
  });

  it('never invents a state: with none known the pull request is a number and a link only', () => {
    show({
      changes: changes({
        pullRequest: {
          number: 9,
          url: 'https://github.com/acme/app/pull/9',
          state: null,
          draft: false,
        },
      }),
    });
    expect(screen.queryByTestId('run-outcome-pr-state')).toBeNull();
    expect(screen.getByRole('link', { name: /#9/ })).toBeInTheDocument();
  });

  it('falls back to the address the run wrote and to its own recorded edits while the branch is not read', () => {
    show({
      changes: undefined,
      run: run({ prUrl: 'https://github.com/acme/app/pull/77' }),
    });
    expect(screen.getByTestId('run-outcome-pr')).toHaveTextContent('PR #77');
    expect(screen.queryByTestId('run-outcome-pr-state')).toBeNull();
    expect(screen.getByTestId('run-outcome-files')).toHaveTextContent('1 file');
    expect(screen.getByTestId('run-outcome-files')).toHaveTextContent('+3 -1');
  });

  it('opens the whole branch’s changes with Review the changes', () => {
    const { onReview } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Review the changes' }));
    expect(onReview).toHaveBeenCalledTimes(1);
  });

  it('offers no review for an assignment that changed no file', () => {
    show({
      summary: summary({ files: [], added: 0, removed: 0 }),
      changes: changes({ files: [] }),
    });
    expect(screen.queryByRole('button', { name: 'Review the changes' })).toBeNull();
    expect(screen.queryByTestId('run-outcome-files')).toBeNull();
  });

  it('says a cost that was not reported, never a zero', () => {
    show({ summary: summary({ costUsd: null }) });
    expect(screen.getByTestId('run-outcome-spent')).toHaveTextContent('4 min · Cost not reported');
  });
});

describe('an assignment that did not finish', () => {
  it('a failed one says why in the agent’s words, in the error colour with the warning triangle, and keeps what it changed reachable', () => {
    show({
      run: run({ status: 'failed' }),
      failure: 'The tests still fail after three attempts.',
      report: null,
    });
    const card = screen.getByTestId('run-outcome');
    expect(card).toHaveAttribute('data-state', 'failed');
    expect(card.className).toContain('border-status-error-border');
    expect(screen.getByTestId('run-outcome-state')).toHaveTextContent('Failed');
    expect(screen.getByTestId('run-outcome-state').className).toContain('text-status-error');
    expect(screen.getByTestId('run-outcome-line')).toHaveTextContent(
      'The tests still fail after three attempts.',
    );
    expect(screen.getByRole('button', { name: 'Review the changes' })).toBeInTheDocument();
  });

  it('a failed one with no reason on record still says it did not finish', () => {
    show({ run: run({ status: 'failed' }), failure: null, report: null });
    expect(screen.getByTestId('run-outcome-line')).toHaveTextContent('Did not finish');
  });

  it('a stopped one is quiet grey, not an error, and says it was stopped', () => {
    show({ run: run({ status: 'stopped' }), report: null });
    const state = screen.getByTestId('run-outcome-state');
    expect(state).toHaveTextContent('Stopped');
    expect(state.className).toContain('text-status-neutral');
    expect(state.className).not.toContain('status-error');
    expect(screen.getByTestId('run-outcome-line')).toHaveTextContent('Stopped before the end');
    expect(screen.getByTestId('run-outcome').className).not.toContain('status-error');
  });
});

describe('a finished research', () => {
  const report = '# Alternatives\n\nThree libraries cover the time zones.';

  it('draws the report whole, with no files, no review and no pull request', () => {
    show({
      run: run({ kind: 'research' }),
      summary: summary({ files: [], added: 0, removed: 0, costUsd: 0.35 }),
      report,
      changes: undefined,
    });
    expect(screen.getByTestId('markdown')).toHaveTextContent(
      'Three libraries cover the time zones.',
    );
    expect(screen.queryByTestId('run-outcome-files')).toBeNull();
    expect(screen.queryByTestId('run-outcome-pr')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review the changes' })).toBeNull();
    expect(screen.getByTestId('run-outcome-spent')).toHaveTextContent('$0.35');
  });

  it('copies the report, and says so for a moment', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    show({ run: run({ kind: 'research' }), report, changes: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(report);
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('continues from here by handing the report, under a line that says so, to the composer', () => {
    const { onContinue } = show({ run: run({ kind: 'research' }), report, changes: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Continue from here' }));
    expect(onContinue).toHaveBeenCalledWith(`Let us continue from this research:\n\n${report}`);
  });

  it('is worded in Italian', async () => {
    mockLocale = 'it';
    show({ run: run({ kind: 'research' }), report, changes: undefined });
    expect(screen.getByRole('button', { name: 'Copia' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continua da qui' })).toBeInTheDocument();
    expect(screen.getByTestId('run-outcome-state')).toHaveTextContent('Completato');
    await waitFor(() => expect(screen.getByTestId('run-outcome')).toBeInTheDocument());
  });
});

describe('which pull request is shown', () => {
  it('prefers the host’s answer, then the address the run wrote, then none', () => {
    const answered = {
      number: 1,
      url: 'https://github.com/a/b/pull/1',
      state: 'open' as const,
      draft: false,
    };
    expect(pullRequestOf(changes({ pullRequest: answered }), 'https://github.com/a/b/pull/2')).toBe(
      answered,
    );
    expect(pullRequestOf(undefined, 'https://github.com/a/b/pull/2')).toEqual({
      number: 2,
      url: 'https://github.com/a/b/pull/2',
      state: null,
      draft: false,
    });
    expect(pullRequestOf(changes(), null)).toBeNull();
  });
});
