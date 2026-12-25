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

it("takes the installation's language over the browser's, as the head does", () => {
  const before = process.env.TENANT_DEFAULT_LOCALE;
  process.env.TENANT_DEFAULT_LOCALE = 'it';
  const user = { id: 'alice', personalization: { language: 'en', timezone: 'Europe/Rome' } };
  expect(send({ 'accept-language': 'en-GB' }, { user })).toEqual({
    'personalization.language': 'it',
  });
  if (before === undefined) {
    delete process.env.TENANT_DEFAULT_LOCALE;
  } else {
    process.env.TENANT_DEFAULT_LOCALE = before;
  }
});
