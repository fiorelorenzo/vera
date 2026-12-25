const mockGetUserById = jest.fn();
const mockFetchInitiative = jest.fn();
const mockFetchJobModel = jest.fn();

jest.mock('~/models', () => ({ getUserById: (...args) => mockGetUserById(...args) }));
jest.mock('~/server/services/tenantChoices', () => ({
  fetchInitiative: (...args) => mockFetchInitiative(...args),
  fetchJobModel: (...args) => mockFetchJobModel(...args),
}));

const { initiativeFor } = require('..');

const user = { id: 'u1', email: 'a@example.com' };

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchInitiative.mockResolvedValue({ on: true, everyMinutes: 180 });
  mockGetUserById.mockResolvedValue({});
  mockFetchJobModel.mockResolvedValue({ job: 'initiative', ref: 'p/m', source: 'automatic' });
});

describe('whether the rounds run for a person', () => {
  it('runs on the model that is theirs, at the frequency of the installation', async () => {
    expect(await initiativeFor(user)).toEqual({ runs: true, ref: 'p/m', everyMinutes: 180 });
    expect(mockFetchJobModel).toHaveBeenCalledWith(user, 'initiative');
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
});
