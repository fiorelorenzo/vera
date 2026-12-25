const mockFetch = jest.fn();
jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));
jest.mock('~/server/services/tenantIdentity', () => ({
  identityHeaders: () => ({ 'x-vera-identity': 'signed' }),
}));
const { fetchChoices, fetchTurnModels } = require('../tenantChoices');

describe('a Settings service that does not answer in time', () => {
  const environment = { ...process.env };
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

  beforeEach(() => {
    process.env.TENANT_SETTINGS_URL = 'http://settings.invalid';
    process.env.TENANT_SETTINGS_API_KEY = 'key';
    global.fetch = mockFetch;
    mockFetch.mockReset();
  });
  afterAll(() => {
    process.env = environment;
  });

  it('is not waited for again right after by the same request, and is asked by the next one', async () => {
    mockFetch.mockRejectedValue(timeout());
    const user = { id: 'u1' };
    await expect(fetchChoices(user)).resolves.toBeNull();
    await expect(fetchTurnModels(user, [{ job: 'titles' }])).resolves.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await fetchChoices({ id: 'u1' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
