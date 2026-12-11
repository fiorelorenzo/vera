import type { TenantRun } from '~/hooks/useTenantRuns';
import { formatElapsed, formatUsage, optionTone, hasLongSubject, taskDuration } from '../taskModel';

const run = (overrides: Partial<TenantRun> & { identifier: string }): TenantRun => ({
  kind: 'task',
  repo: 'assistant',
  subject: null,
  status: 'running',
  waitingOn: null,
  report: null,
  conversationId: null,
  startedAt: '2026-10-15T16:00:00Z',
  endedAt: null,
  exitCode: null,
  branch: null,
  usage: null,
  liveUsage: null,
  seen: false,
  ...overrides,
});

describe('time', () => {
  it('formats an elapsed time in units both languages share', () => {
    expect(formatElapsed(35_000)).toBe('35 s');
    expect(formatElapsed(4 * 60_000)).toBe('4 min');
    expect(formatElapsed(72 * 60_000)).toBe('1 h 12 min');
    expect(formatElapsed(2 * 3_600_000)).toBe('2 h');
    expect(formatElapsed(-5_000)).toBe('0 s');
  });

  // The chat note of a finished run is written by `packages/core/duration.mjs` with the same table (`duration.test.mjs`):
  // the panel and the note must never disagree about how long a run took.
  it('agrees with the host formatter on every case of its table', () => {
    const cases: Array<[number, string]> = [
      [-5000, '0 s'],
      [0, '0 s'],
      [40_000, '40 s'],
      [59_999, '59 s'],
      [60_000, '1 min'],
      [4 * 60_000, '4 min'],
      [3_600_000, '1 h'],
      [72 * 60_000, '1 h 12 min'],
    ];
    cases.forEach(([ms, text]) => expect(formatElapsed(ms)).toBe(text));
  });

  it('measures a live task to now and an ended one to its end', () => {
    const now = Date.parse('2026-10-15T16:10:00Z');
    expect(taskDuration(run({ identifier: 'A' }), now)).toBe('10 min');
    expect(
      taskDuration(
        run({ identifier: 'A', status: 'finished', endedAt: '2026-10-15T16:03:00Z' }),
        now,
      ),
    ).toBe('3 min');
    expect(taskDuration(run({ identifier: 'A', startedAt: null }), now)).toBeNull();
    expect(
      taskDuration(run({ identifier: 'A', status: 'stopped', endedAt: null }), now),
    ).toBeNull();
  });
});

describe('optionTone', () => {
  it.each([
    ['Sì, fai clic', 'yes'],
    ['Approve', 'yes'],
    ['No, lascia stare', 'no'],
    ['Salta Alibaba', 'choice'],
    ["I'm done", 'choice'],
    ['Ho fatto', 'choice'],
    ['Cancel', 'no'],
  ])('%s is %s', (label, tone) => {
    expect(optionTone(label)).toBe(tone);
  });
});

describe('hasLongSubject', () => {
  it('is false for a title the row shows whole, true for a brief', () => {
    expect(hasLongSubject('Aggiorna il README di pitchbox')).toBe(false);
    expect(hasLongSubject('x'.repeat(81))).toBe(true);
    expect(hasLongSubject('Two\nparagraphs')).toBe(true);
  });
});

describe('formatUsage', () => {
  const usage = { used: 60605, size: 1000000, costUsd: 0.48 };
  it('formats tokens and cost in the reader language', () => {
    expect(formatUsage(usage, 'it').replace(/\u00a0/g, ' ')).toBe('60.605 / 1.000.000 · 0,48 $');
    expect(formatUsage(usage, 'en')).toBe('60,605 / 1,000,000 · $0.48');
  });
  it('leaves out what the agent did not report', () => {
    expect(formatUsage({ used: 1200 }, 'en')).toBe('1,200');
    expect(formatUsage({ costUsd: 0.5 }, 'en')).toBe('$0.50');
    expect(formatUsage({}, 'en')).toBe('');
  });
});
