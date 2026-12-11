import { findTurnError, resolveScheduledTurnOutcome } from './outcome';

const UPSTREAM =
  'The model provider could not complete this request.\n' +
  JSON.stringify({ type: 'upstream_model_error', status: 400 });

describe('findTurnError', () => {
  it('returns the text of the first error part', () => {
    expect(
      findTurnError([
        { type: 'text', text: 'partial' },
        { type: 'error', error: UPSTREAM },
        { type: 'error', error: 'later' },
      ]),
    ).toBe(UPSTREAM);
  });

  it('names a failure whose error part carries no text', () => {
    expect(findTurnError([{ type: 'error' }])).toBe('Generation failed');
    expect(findTurnError([{ type: 'error', error: '  ' }])).toBe('Generation failed');
  });

  it.each([undefined, null, 'text', [], [{ type: 'text', text: 'ok' }], [null, 1, 'x']])(
    'finds nothing in %j',
    (content) => {
      expect(findTurnError(content)).toBeUndefined();
    },
  );
});

describe('resolveScheduledTurnOutcome', () => {
  const errorContent = [{ type: 'error', error: UPSTREAM }];

  it('settles a turn that ended on an upstream model error as an error with its text', () => {
    expect(resolveScheduledTurnOutcome({ content: errorContent })).toEqual({
      status: 'error',
      error: UPSTREAM,
    });
  });

  it('settles a clean turn as a success without an error', () => {
    expect(resolveScheduledTurnOutcome({ content: [{ type: 'text', text: 'ok' }] })).toEqual({
      status: 'success',
    });
  });

  it.each([
    [{ aborted: true }, 'Scheduled run was stopped'],
    [{ preemptIncomplete: true }, 'Scheduled run was interrupted before completion'],
    [{ stepLimitReached: true }, 'Scheduled run reached its tool call limit before completion'],
  ])('keeps %j interrupted even when an error part is present', (end, error) => {
    expect(resolveScheduledTurnOutcome({ ...end, content: errorContent })).toEqual({
      status: 'interrupted',
      error,
    });
  });
});
