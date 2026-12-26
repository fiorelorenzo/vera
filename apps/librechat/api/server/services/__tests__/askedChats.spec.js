const { appsOfChats } = require('~/server/services/outside/askedChats');

/** A connection holding the two collections, answering `find` by the fields these reads filter on. */
const holding = (collections) => ({
  collection: (name) => ({
    find: (filter) => ({
      toArray: async () =>
        collections[name].filter((row) =>
          Object.entries(filter).every(([key, value]) =>
            value.$in ? value.$in.includes(row[key]) : row[key] === value,
          ),
        ),
    }),
  }),
});

describe('appsOfChats', () => {
  const connection = holding({
    tenantoutsideasks: [
      { userId: 'u1', conversationId: 'c1', grantId: 'g1' },
      { userId: 'u2', conversationId: 'c2', grantId: 'g1' },
    ],
    tenantoutsideaccesses: [{ grantId: 'g1', name: 'Ledger Desk' }],
  });

  it('names the app of the viewer’s asked chats, and of no other chat or person', async () => {
    const apps = await appsOfChats('u1', ['c1', 'c2', 'c3'], connection);

    expect([...apps]).toEqual([['c1', 'Ledger Desk']]);
  });
});
