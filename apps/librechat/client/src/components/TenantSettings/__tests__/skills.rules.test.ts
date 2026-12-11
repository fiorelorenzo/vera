import {
  actorLabel,
  bodyCounters,
  canSave,
  descriptionState,
  isValidName,
  lineCount,
  nameProblem,
  refusal,
} from '../skills/rules';
import type { TeamSkillLimits } from '../useTeamSkills';

const limits: TeamSkillLimits = {
  bodyChars: 100,
  bodyLines: 4,
  descriptionMin: 20,
  descriptionMax: 60,
  referenceChars: 500,
  references: 3,
  max: 10,
};
const GOOD_DESCRIPTION = 'Use when the team asks for the weekly report';

describe('team skill names', () => {
  it.each(['weekly-report', 'a', 'a1-b2-c3', 'one-two-three-four-five-six'])(
    'accepts %s',
    (name) => {
      expect(nameProblem(name)).toBeNull();
      expect(isValidName(name)).toBe(true);
    },
  );

  it('flags nothing while the field is empty, and does not allow saving it', () => {
    expect(nameProblem('')).toBeNull();
    expect(isValidName('')).toBe(false);
  });

  it.each([
    ['Weekly-report', 'format'],
    ['1report', 'format'],
    ['weekly--report', 'format'],
    ['weekly-', 'format'],
    ['weekly report', 'format'],
    ['one-two-three-four-five-six-seven', 'words'],
    [`a${'b'.repeat(48)}`, 'length'],
  ])('refuses %s as %s', (name, problem) => {
    expect(nameProblem(name)).toBe(problem);
    expect(isValidName(name)).toBe(false);
  });

  it('keeps a name of exactly 48 characters', () => {
    expect(isValidName(`a${'b'.repeat(47)}`)).toBe(true);
  });
});

describe('the counters against the service limits', () => {
  it('counts lines the way a person does: empty has none, a trailing newline opens none', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount('one')).toBe(1);
    expect(lineCount('one\ntwo')).toBe(2);
    expect(lineCount('one\ntwo\n')).toBe(2);
    expect(lineCount('one\n\nthree')).toBe(3);
  });

  it('is over only past the limit, never at it', () => {
    expect(bodyCounters('x'.repeat(100), limits).chars.over).toBe(false);
    expect(bodyCounters('x'.repeat(101), limits).chars.over).toBe(true);
    expect(bodyCounters('a\nb\nc\nd', limits).lines.over).toBe(false);
    expect(bodyCounters('a\nb\nc\nd\ne', limits).lines).toEqual({ used: 5, max: 4, over: true });
  });

  it('measures the description trimmed, against both ends', () => {
    expect(descriptionState('   ', limits)).toBe('empty');
    expect(descriptionState('Use when short', limits)).toBe('short');
    expect(descriptionState(GOOD_DESCRIPTION, limits)).toBe('ok');
    expect(descriptionState(`  ${'x'.repeat(60)}  `, limits)).toBe('ok');
    expect(descriptionState('x'.repeat(61), limits)).toBe('long');
  });

  it('allows saving only a valid name, a description in range and a body inside both limits', () => {
    const draft = { name: 'weekly-report', description: GOOD_DESCRIPTION, body: 'Step one' };
    expect(canSave(draft, limits)).toBe(true);
    expect(canSave({ ...draft, name: 'Weekly' }, limits)).toBe(false);
    expect(canSave({ ...draft, description: 'Use when' }, limits)).toBe(false);
    expect(canSave({ ...draft, body: '  \n' }, limits)).toBe(false);
    expect(canSave({ ...draft, body: 'x'.repeat(101) }, limits)).toBe(false);
    expect(canSave({ ...draft, body: 'a\nb\nc\nd\ne' }, limits)).toBe(false);
  });

  it('does not judge the `Use when` rule: the service does', () => {
    const draft = { name: 'weekly-report', description: 'x'.repeat(30), body: 'Step one' };
    expect(canSave(draft, limits)).toBe(true);
  });
});

describe('who made a change', () => {
  it('drops the team: prefix and leaves any other label alone', () => {
    expect(actorLabel('team:alice@example.com')).toBe('alice@example.com');
    expect(actorLabel('operator')).toBe('operator');
  });

  it('says nothing when the service did not say who', () => {
    expect(actorLabel(null)).toBeNull();
    expect(actorLabel(undefined)).toBeNull();
    expect(actorLabel('')).toBeNull();
    expect(actorLabel('team:')).toBeNull();
  });
});

describe('a refusal by the service', () => {
  it("reads the message and every problem in the service's words", () => {
    const error = {
      response: {
        data: {
          ok: false,
          code: 'refused',
          message: 'the skill was refused',
          problems: [
            { message: 'The description must start with "Use when".' },
            {},
            { message: 'The body is empty.' },
          ],
        },
      },
    };
    expect(refusal(error)).toEqual({
      message: 'the skill was refused',
      problems: ['The description must start with "Use when".', 'The body is empty.'],
    });
  });

  it('is empty for an error that carries no answer', () => {
    expect(refusal(new Error('network'))).toEqual({ message: '', problems: [] });
    expect(refusal(null)).toEqual({ message: '', problems: [] });
  });
});
