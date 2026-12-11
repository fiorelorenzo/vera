import { problemText } from '../useTenantSettings';

const refused = (data: Record<string, unknown>) => ({ response: { status: 422, data } });

describe('problemText', () => {
  it('says the service sentence once when it is the answer and its only problem', () => {
    const sentence = 'That repository is already added.';
    expect(problemText(refused({ message: sentence, problems: [{ message: sentence }] }))).toBe(
      sentence,
    );
  });

  it('says a problem once when the answer wraps it, and joins different ones', () => {
    const wrapped = refused({
      message: 'the result is not a valid configuration: web-app is taken',
      problems: [{ message: 'web-app is taken' }],
    });
    expect(problemText(wrapped)).toBe('the result is not a valid configuration: web-app is taken');
    expect(problemText(refused({ message: 'one', problems: [{ message: 'two' }] }))).toBe(
      'one - two',
    );
  });

  it('is empty for an error that is not a refusal of the service', () => {
    expect(problemText(null)).toBe('');
    expect(problemText(new Error('network'))).toBe('');
  });
});
