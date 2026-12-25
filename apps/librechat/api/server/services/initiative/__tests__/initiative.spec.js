const mockGetUserById = jest.fn();
const mockFetchInitiative = jest.fn();
const mockFetchJobModel = jest.fn();

jest.mock('~/models', () => ({ getUserById: (...args) => mockGetUserById(...args) }));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchInitiative: (...args) => mockFetchInitiative(...args),
  fetchJobModel: (...args) => mockFetchJobModel(...args),
}));

const { initiativeFor, initiativeAvailable } = require('..');

const user = { id: 'u1', email: 'a@example.com' };

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchInitiative.mockResolvedValue({ on: true, everyMinutes: 180 });
  mockGetUserById.mockResolvedValue({});
  mockFetchJobModel.mockResolvedValue({ job: 'initiative', ref: 'p/m', source: 'automatic' });
});

describe('whether the rounds run for a person', () => {
  it('runs on the model that is theirs, at the frequency of the installation', async () => {
    expect(await initiativeFor(user)).toEqual({
      runs: true,
      ref: 'p/m',
      account: null,
      everyMinutes: 180,
    });
    expect(mockFetchJobModel).toHaveBeenCalledWith(user, 'initiative', {
      background: true,
      route: true,
    });
  });

  it('is off for everyone when it is off for the installation, whatever the person chose', async () => {
    mockFetchInitiative.mockResolvedValue({ on: false, everyMinutes: 60 });
    mockGetUserById.mockResolvedValue({ personalization: { initiative: true } });
    expect(await initiativeFor(user)).toEqual({ runs: false, reason: 'off', everyMinutes: 60 });
    expect(mockFetchJobModel).not.toHaveBeenCalled();
  });

  it('does not run for a person who turned it off, and asks for no model for them', async () => {
    mockGetUserById.mockResolvedValue({ personalization: { initiative: false } });
    expect(await initiativeFor(user)).toMatchObject({ runs: false, reason: 'person_off' });
    expect(mockFetchJobModel).not.toHaveBeenCalled();
  });

  it('says why when nothing of theirs can run it or nothing can be asked', async () => {
    mockFetchJobModel.mockResolvedValue({ job: 'initiative', ref: null, reason: 'no_model' });
    expect(await initiativeFor(user)).toMatchObject({ runs: false, reason: 'no_model' });
    mockFetchInitiative.mockResolvedValue(null);
    expect(await initiativeFor(user)).toEqual({ runs: false, reason: 'unavailable' });
  });

  it('waits while the plan is nearly used up, and names the account it may spend as background work', async () => {
    mockFetchJobModel.mockResolvedValue({
      ref: null,
      reason: 'window',
      resetsAt: '2026-03-02T12:00:00Z',
    });
    expect(await initiativeFor(user)).toMatchObject({
      runs: false,
      reason: 'window',
      resetsAt: '2026-03-02T12:00:00Z',
    });
    mockFetchJobModel.mockResolvedValue({ ref: 'plan/sonnet', route: { accounts: [] } });
    expect(await initiativeFor(user)).toMatchObject({ runs: false, reason: 'account_unavailable' });
    mockFetchJobModel.mockResolvedValue({
      ref: 'plan/sonnet',
      route: { accounts: [{ id: 'a', prefix: 'abc' }] },
    });
    expect(await initiativeFor(user)).toMatchObject({ runs: true, account: 'abc' });
  });
});

describe('whether the installation has the rounds on', () => {
  it('asks the Settings service once a minute, and remembers no answer it did not get', async () => {
    mockFetchInitiative.mockReset().mockResolvedValueOnce(null);
    const at = Date.now();
    expect(await initiativeAvailable({ id: 'a' }, at)).toBe(false);
    mockFetchInitiative.mockResolvedValue({ on: true, everyMinutes: 60 });
    expect(await initiativeAvailable({ id: 'a' }, at)).toBe(true);
    expect(await initiativeAvailable({ id: 'b' }, at + 30_000)).toBe(true);
    expect(mockFetchInitiative).toHaveBeenCalledTimes(2);
    mockFetchInitiative.mockResolvedValue({ on: false, everyMinutes: 60 });
    expect(await initiativeAvailable({ id: 'a' }, at + 61_000)).toBe(false);
  });
});
