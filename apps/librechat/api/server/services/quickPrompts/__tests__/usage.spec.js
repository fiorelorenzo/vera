jest.mock('~/server/services/tenantModel', () => ({}));
jest.mock('~/server/services/Config/app', () => ({}));
const mockSpend = jest.fn();
const mockStructured = jest.fn();
jest.mock('~/models', () => ({
  spendTokens: (...args) => mockSpend(...args),
  spendStructuredTokens: (...args) => mockStructured(...args),
}));

const { spend, usageOf } = require('../model');

const answer = (input) => ({
  usage_metadata: {
    input_tokens: input,
    output_tokens: 5,
    input_token_details: { cache_creation: 20, cache_read: 70 },
  },
});

/** Anthropic's count holds the cached tokens, Bedrock's leaves them out: the whole prompt is the same, and bills the same. */
it('counts and bills the cached part of a prompt once, on either kind of provider', async () => {
  const whole = { promptTokens: 100, completionTokens: 5, cacheWrite: 20, cacheRead: 70 };
  expect(usageOf(answer(100), 'anthropic')).toEqual(whole);
  expect(usageOf(answer(10), 'bedrock')).toEqual(whole);
  await spend(
    { id: 'alice' },
    { modelId: 'sonnet', endpoint: 'bedrock' },
    usageOf(answer(10), 'bedrock'),
    {},
    'initiative',
  );
  expect(mockStructured.mock.calls[0][1]).toEqual({
    promptTokens: { input: 10, write: 20, read: 70 },
    completionTokens: 5,
  });
  expect(mockSpend).not.toHaveBeenCalled();
});
