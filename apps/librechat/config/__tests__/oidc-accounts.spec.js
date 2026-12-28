jest.mock('../connect', () => jest.fn(async () => undefined));
jest.mock('~/cache/getLogStores', () => jest.fn());
jest.mock('@librechat/api', () => ({
  hashSecret: async (plain) => `hashed(${plain})`,
  createPasswordResetUpdate: (password) => ({
    password,
    credentialsChangedAt: new Date('2026-01-01T00:00:00.000Z'),
  }),
  restampRetirementCutoff: (field, _userId, stampedAt, write) =>
    write({ [field]: new Date() }, { [field]: stampedAt }),
}));
jest.mock('@librechat/data-schemas', () => ({
  createModels: () => ({ User: {}, Session: {}, Passkey: {}, Agent: {} }),
  createMethods: () => ({}),
}));

const { run } = require('../oidc-accounts');

/** A users collection, the stores that hold a person's sessions, and the data layer the script uses, in memory. */
function fakeDeps(users, { password = 'a-long-generated-password', agents = [] } = {}) {
  const calls = [];
  const created = [];
  const User = {
    findOne: (filter) => {
      const found = users.find((user) => user.email === filter.email) ?? null;
      return Object.assign(Promise.resolve(found), { lean: async () => found });
    },
    find: (filter) => ({
      lean: async () =>
        users.filter(
          (user) =>
            user.provider === filter.provider &&
            !filter.role?.$nin.includes(user.role) &&
            !filter.email.$nin.includes(user.email),
        ),
    }),
    updateOne: jest.fn(async (filter, update) => {
      const user = users.find((u) => u._id === filter._id);
      Object.assign(user, update.$set);
      for (const key of Object.keys(update.$unset ?? {})) {
        delete user[key];
      }
      calls.push(`write ${user.email}`);
    }),
  };
  const methods = {
    createUser: jest.fn(async (data) => {
      const user = { _id: `id-${users.length + 1}`, ...data };
      users.push(user);
      created.push(user);
      return user;
    }),
    updateUser: jest.fn(async (id, update) => {
      const user = users.find((u) => u._id === id);
      Object.assign(user, update);
      calls.push(`update ${user.email} ${Object.keys(update).join(',')}`);
      return user;
    }),
    awaitAuthUserDocEviction: jest.fn(async (id) => {
      calls.push(`evict ${id}`);
    }),
  };
  const Session = {
    deleteMany: jest.fn(async ({ user }) => {
      calls.push(`sessions ${user}`);
    }),
  };
  const Passkey = {
    deleteMany: jest.fn(async ({ user }) => {
      calls.push(`passkeys ${user}`);
    }),
  };
  const Agent = {
    find: () => ({ lean: async () => agents }),
    updateOne: jest.fn(async ({ _id }, { $set }) => {
      Object.assign(
        agents.find((a) => a._id === _id),
        $set,
      );
    }),
  };
  const grantOwner = jest.fn(async () => undefined);
  return {
    User,
    Session,
    Passkey,
    Agent,
    methods,
    grantOwner,
    readPassword: async () => password,
    created,
    calls,
  };
}

describe('oidc-accounts: sync-account', () => {
  it('makes a local ADMIN with a hashed password, on no allowed domain', async () => {
    const deps = fakeDeps([]);
    const result = await run(
      ['sync-account', 'Vera-Sync@vera.example.com', 'Vera sync', 'vera-sync'],
      deps,
    );
    expect(result).toEqual({ command: 'sync-account', created: true, id: 'id-1' });
    expect(deps.created[0]).toMatchObject({
      provider: 'local',
      email: 'vera-sync@vera.example.com',
      role: 'ADMIN',
      emailVerified: true,
      password: 'hashed(a-long-generated-password)',
    });
  });

  it('replaces the password of an existing account the way a reset does: stamp, passkeys, sessions, cutoff, cache', async () => {
    const users = [
      {
        _id: 'u1',
        email: 'vera-sync@vera.example.com',
        provider: 'local',
        role: 'USER',
        password: 'old',
      },
    ];
    const deps = fakeDeps(users);
    const result = await run(
      ['sync-account', 'vera-sync@vera.example.com', 'Vera sync', 'vera-sync'],
      deps,
    );
    expect(result).toEqual({ command: 'sync-account', created: false, id: 'u1' });
    expect(users[0]).toMatchObject({
      role: 'ADMIN',
      password: 'hashed(a-long-generated-password)',
      emailVerified: true,
    });
    expect(users[0].credentialsChangedAt).toBeInstanceOf(Date);
    expect(deps.methods.createUser).not.toHaveBeenCalled();
    expect(deps.calls).toEqual([
      'update vera-sync@vera.example.com password,credentialsChangedAt,role,emailVerified',
      'passkeys u1',
      'sessions u1',
      'update vera-sync@vera.example.com credentialsChangedAt',
      'evict u1',
    ]);
  });

  it('still runs every step when one fails, and then raises the first failure', async () => {
    const users = [
      { _id: 'u1', email: 'vera-sync@vera.example.com', provider: 'local', password: 'old' },
    ];
    const deps = fakeDeps(users);
    deps.Passkey.deleteMany.mockRejectedValueOnce(new Error('passkeys down'));
    await expect(
      run(['sync-account', 'vera-sync@vera.example.com', 'n', 'u'], deps),
    ).rejects.toThrow('passkeys down');
    expect(deps.Session.deleteMany).toHaveBeenCalled();
    expect(deps.methods.awaitAuthUserDocEviction).toHaveBeenCalled();
  });

  it("refuses an address that belongs to a provider's account, and a short password", async () => {
    const users = [{ _id: 'u1', email: 'vera-sync@vera.example.com', provider: 'openid' }];
    await expect(
      run(['sync-account', 'vera-sync@vera.example.com', 'n', 'u'], fakeDeps(users)),
    ).rejects.toThrow(/openid provider/);
    await expect(
      run(['sync-account', 'x@vera.example.com', 'n', 'u'], fakeDeps([], { password: 'short' })),
    ).rejects.toThrow(/at least 12/);
  });
});

describe('oidc-accounts: link-password-accounts', () => {
  const people = () => [
    { _id: 'u1', email: 'owner@example.com', provider: 'local', password: 'h1' },
    { _id: 'u2', email: 'ann@example.com', provider: 'local', password: 'h2' },
    { _id: 'u3', email: 'vera-sync@vera.example.com', provider: 'local', password: 'h3' },
    { _id: 'u4', email: 'bob@example.com', provider: 'openid' },
    { _id: 'u5', email: 'guest@example.org', provider: 'local', password: 'h5', role: 'GUEST' },
    { _id: 'u6', email: 'pat@example.org', provider: 'local', password: 'h6', role: 'PERSON' },
  ];
  const KEEP = '--keep=Vera-Sync@vera.example.com';

  it('turns every local account but the kept one into an OpenID account with no password, and retires its sessions', async () => {
    const users = people();
    const deps = fakeDeps(users);
    const result = await run(['link-password-accounts', KEEP], deps);
    expect(result.linked).toEqual(['owner@example.com', 'ann@example.com']);
    expect(users.map((u) => [u.email, u.provider, 'password' in u])).toEqual([
      ['owner@example.com', 'openid', false],
      ['ann@example.com', 'openid', false],
      ['vera-sync@vera.example.com', 'local', true],
      ['bob@example.com', 'openid', false],
      /* a guest from outside has no provider account: its password is the one way it signs in */
      ['guest@example.org', 'local', true],
      ['pat@example.org', 'local', true],
    ]);
    for (const id of ['u1', 'u2']) {
      expect(deps.calls).toEqual(
        expect.arrayContaining([`passkeys ${id}`, `sessions ${id}`, `evict ${id}`]),
      );
    }
    expect(
      deps.calls.filter((c) => c.includes('u3') || c.includes('u5') || c.includes('u6')),
    ).toEqual([]);
  });

  it('changes nothing on a dry run, and a second run finds nothing left', async () => {
    const users = people();
    const deps = fakeDeps(users);
    const dry = await run(['link-password-accounts', KEEP, '--dry-run'], deps);
    expect(dry.linked).toHaveLength(2);
    expect(deps.calls).toEqual([]);
    await run(['link-password-accounts', KEEP], deps);
    expect((await run(['link-password-accounts', KEEP], deps)).linked).toEqual([]);
  });

  it("hands the voices a converted account wrote to the sync account, and only those: an id naming someone else's agent is left alone", async () => {
    const users = people();
    const agents = [
      { _id: 'a1', id: 'agent_chat', author: 'u1' },
      { _id: 'a2', id: 'agent_sync', author: 'u3' },
      { _id: 'a3', id: 'agent_bobs', author: 'u4' },
    ];
    const deps = fakeDeps(users, { agents });
    const result = await run(
      ['link-password-accounts', KEEP, '--adopt=agent_chat,agent_sync,agent_bobs'],
      deps,
    );
    expect(result.adopted).toEqual(['agent_chat']);
    expect(agents.map((a) => a.author)).toEqual(['u3', 'u3', 'u4']);
    expect(deps.grantOwner).toHaveBeenCalledTimes(1);
    expect(deps.grantOwner).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent_chat' }),
      'u3',
    );
  });

  it('reports what a dry run would adopt and writes nothing, and refuses to adopt for an account that does not exist', async () => {
    const agents = [{ _id: 'a1', id: 'agent_chat', author: 'u1' }];
    const deps = fakeDeps(people(), { agents });
    const dry = await run(
      ['link-password-accounts', KEEP, '--adopt=agent_chat', '--dry-run'],
      deps,
    );
    expect(dry.adopted).toEqual(['agent_chat']);
    expect(agents[0].author).toBe('u1');
    expect(deps.grantOwner).not.toHaveBeenCalled();
    await expect(
      run(
        ['link-password-accounts', '--keep=nobody@vera.example.com', '--adopt=agent_chat'],
        fakeDeps(people(), { agents }),
      ),
    ).rejects.toThrow(/needs the sync account/);
  });
});

describe('oidc-accounts: inspect-account', () => {
  it('says whether an address exists, which provider holds it and whether the provider has claimed it', async () => {
    const users = [
      {
        _id: 'u1',
        email: 'owner@example.com',
        provider: 'openid',
        openidId: 'sub-1',
        role: 'ADMIN',
      },
      { _id: 'u2', email: 'ann@example.com', provider: 'openid', role: 'USER' },
    ];
    const deps = fakeDeps(users);
    expect(await run(['inspect-account', 'Owner@Example.com'], deps)).toEqual({
      command: 'inspect-account',
      found: true,
      id: 'u1',
      provider: 'openid',
      claimed: true,
      role: 'ADMIN',
    });
    expect((await run(['inspect-account', 'ann@example.com'], deps)).claimed).toBe(false);
    expect(await run(['inspect-account', 'nobody@example.com'], deps)).toEqual({
      command: 'inspect-account',
      found: false,
    });
  });
});
