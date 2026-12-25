const mockUpdateUser = jest.fn().mockResolvedValue();
jest.mock('~/models', () => ({ updateUser: (...args) => mockUpdateUser(...args) }));

const { rememberLocale } = require('../timezone');

const send = (headers, extra = {}) => {
  mockUpdateUser.mockClear();
  const next = jest.fn();
  rememberLocale(
    {
      user: { id: 'alice', personalization: { language: 'it', timezone: 'Europe/Rome' } },
      body: {},
      headers,
      ...extra,
    },
    {},
    next,
  );
  expect(next).toHaveBeenCalled();
  return mockUpdateUser.mock.calls[0]?.[1];
};

it('keeps the language and zone a browser names, and nothing a request does not name', () => {
  expect(send({})).toBeUndefined();
  expect(send({ 'accept-language': 'en-GB,en;q=0.9' })).toEqual({
    'personalization.language': 'en',
  });
  expect(send({ cookie: 'lang=it-IT', 'accept-language': 'en' })).toBeUndefined();
});

it('keeps nothing from a scheduled or woken run', () => {
  expect(
    send({ 'accept-language': 'en' }, { _isAgentTrigger: true, body: { timezone: 'UTC' } }),
  ).toBeUndefined();
});
