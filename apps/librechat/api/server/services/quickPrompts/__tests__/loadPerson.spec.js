const mockGetUserById = jest.fn();
jest.mock('~/models', () => ({ getUserById: (...args) => mockGetUserById(...args) }));

const { loadPerson } = require('..');

const person = { _id: 'u1', email: 'a@example.com', role: 'USER' };

describe('who the background jobs may work for', () => {
  it.each([
    ['access ended', { accessEndedAt: new Date() }],
    ['guest days ran out', { guestExpiresAt: new Date(Date.now() - 1000) }],
    ['account being deleted', { agentTriggerDeletionStartedAt: new Date() }],
    ['account became a guest’s', { role: 'GUEST' }],
    ['account became a person’s own', { role: 'PERSON' }],
  ])('is nobody whose %s', async (_why, extra) => {
    mockGetUserById.mockResolvedValue({ ...person, ...extra });
    expect(await loadPerson('u1')).toBeNull();
  });

  it('is a person in good standing, and the fields that say otherwise are asked for', async () => {
    mockGetUserById.mockResolvedValue({ ...person, guestExpiresAt: new Date(Date.now() + 60_000) });
    expect(await loadPerson('u1')).toMatchObject({ id: 'u1' });
    expect(mockGetUserById.mock.calls.at(-1)[1]).toEqual(expect.stringContaining('accessEndedAt'));
    expect(mockGetUserById.mock.calls.at(-1)[1]).toEqual(expect.stringContaining('guestExpiresAt'));
  });

  it('keeps the tenant, without which their waiting chats are not found', async () => {
    mockGetUserById.mockResolvedValue({ ...person, tenantId: 'home' });
    expect(await loadPerson('u1')).toMatchObject({ tenantId: 'home' });
    expect(mockGetUserById.mock.calls.at(-1)[1]).toEqual(expect.stringContaining('tenantId'));
  });
});
