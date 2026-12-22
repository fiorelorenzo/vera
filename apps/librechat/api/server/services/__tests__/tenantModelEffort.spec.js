jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));

const { parametersFor } = require('../tenantModel');

const EFFORTS = {
  'a/sonnet-4-6': { quick: { effort: 'low' }, deep: { effort: 'max' } },
  'o/gpt-5': { quick: { reasoning_effort: 'low' }, deep: { reasoning_effort: 'high' } },
};
const target = (ref, providerKind) => ({
  ref,
  providerKind,
  endpoint: providerKind === 'anthropic' ? 'anthropic' : 'openAI',
});

beforeAll(() => {
  process.env.TENANT_EFFORT_MODELS = JSON.stringify(EFFORTS);
});
afterAll(() => delete process.env.TENANT_EFFORT_MODELS);

it("says the effort again in the target model's own words and values", () => {
  const deep = { effort: 'xhigh' };
  expect(parametersFor(target('a/sonnet-4-6', 'anthropic'), deep).effort).toBe('max');
  expect(parametersFor(target('o/gpt-5', 'openai'), deep)).toMatchObject({
    reasoning_effort: 'high',
  });
  expect(parametersFor(target('o/gpt-5', 'openai'), deep).effort).toBeUndefined();
  expect(parametersFor(target('a/haiku', 'anthropic'), deep).effort).toBeUndefined();
});
