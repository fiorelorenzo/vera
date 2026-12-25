const { AccessRoleIds, PrincipalType, ResourceType } = require('librechat-data-provider');
const {
  rosterSearch,
  createGuardSharedLinkAccess,
  isOwnerServing,
  honoursPublicGrant,
} = require('../tenantChatShare');
const access = require('../tenantAccess');

const TENANT = {
  owner: 'owner@example.com',
  member: { grants: [] },
  roles: [
    { name: 'amministrazione-root', admin: true, members: ['boss@example.com'], grants: [] },
    { name: 'sales', admin: false, members: ['ann@example.com'], grants: ['sharing'] },
    {
      name: 'support',
      admin: false,
      members: ['bob@example.com', 'vera-sync@example.com', 'gone@example.com'],
      grants: [],
    },
  ],
};
const ann = { id: 'a'.repeat(24), email: 'ann@example.com' };
const bob = { id: 'b'.repeat(24), email: 'bob@example.com' };
const owner = { id: 'c'.repeat(24), email: 'owner@example.com' };
const VIEWER = AccessRoleIds.SHARED_LINK_VIEWER;

let saved;
beforeEach(() => {
  saved = process.env.TENANT_ACCESS;
  process.env.TENANT_ACCESS = JSON.stringify(TENANT);
});
afterEach(() => {
  if (saved === undefined) {
    delete process.env.TENANT_ACCESS;
  } else {
    process.env.TENANT_ACCESS = saved;
  }
});

const user = (id, name, extra = {}) => ({
  type: PrincipalType.USER,
  id,
  name,
  source: 'local',
  idOnTheSource: id,
  ...extra,
});
const role = (name) => ({
  type: PrincipalType.ROLE,
  id: name,
  name,
  source: 'local',
  idOnTheSource: name,
});
const group = (name) => ({
  type: PrincipalType.GROUP,
  id: name,
  name,
  source: 'entra',
  idOnTheSource: name,
});

/** The head's accounts by id: two listed people, one listed person whose access ended, the sync account (listed, to prove it is refused), one account no role lists. */
const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const GONE = 'd'.repeat(24);
const SYNC = 'e'.repeat(24);
const UNLISTED = 'f'.repeat(24);
const directory = {
  [A]: { _id: A, email: 'ann@example.com' },
  [B]: { _id: B, email: 'Bob@Example.com' },
  [GONE]: { _id: GONE, email: 'gone@example.com', accessEndedAt: new Date() },
  [SYNC]: { _id: SYNC, email: 'vera-sync@example.com' },
  [UNLISTED]: { _id: UNLISTED, email: 'stranger@example.com' },
};
const findAccounts = jest.fn(async (filter) =>
  filter._id.$in.map((id) => directory[String(id)]).filter(Boolean),
);

describe('rosterSearch', () => {
  const found = [
    user(A, 'Ann', {
      email: 'ann@example.com',
      avatar: 'https://x/y.png',
      username: 'ann',
      role: 'USER',
    }),
    user(GONE, 'Gone'),
    user(SYNC, 'Sync'),
    user(UNLISTED, 'Stranger'),
    group('company'),
  ];
  const search = jest.fn(async (_q, _limit, types) =>
    found.filter((p) => (types ?? []).includes(p.type)),
  );
  const findUsers = findAccounts;
  const names = (results) => results.map((p) => p.name);

  beforeEach(() => jest.clearAllMocks());

  it('offers the people of the roster only: not an account whose access ended, not the sync account, not one no role lists, and never a group', async () => {
    const results = await rosterSearch(search, { findUsers })('zzz', 10, [
      PrincipalType.USER,
      PrincipalType.GROUP,
    ]);

    expect(search).toHaveBeenCalledWith('zzz', 10, [PrincipalType.USER]);
    expect(names(results)).toEqual(['Ann']);
    expect(Object.keys(results[0]).sort()).toEqual([
      'email',
      'id',
      'idOnTheSource',
      'name',
      'source',
      'type',
    ]);
  });

  it('finds the roles of the tenant file by their names, the administrators by the name the file gives them, and the member role by its words', async () => {
    const run = async (query) =>
      rosterSearch(search, { findUsers })(query, 10, [PrincipalType.ROLE]);

    expect(names(await run('sal'))).toEqual(['sales']);
    expect(await run('amministr')).toEqual([
      expect.objectContaining({ id: 'ADMIN', name: 'amministrazione-root' }),
    ]);
    expect(names(await run('tutti'))).toEqual(['USER']);
    expect(names(await run('leftover'))).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('answers nothing, without searching, when only groups were asked for', async () => {
    expect(await rosterSearch(search, { findUsers })('a', 10, [PrincipalType.GROUP])).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('is the plain search when the tenant layer is off', async () => {
    delete process.env.TENANT_ACCESS;
    const results = await rosterSearch(search, { findUsers })('a', 10, [PrincipalType.GROUP]);
    expect(names(results)).toEqual(['company']);
    expect(findUsers).not.toHaveBeenCalled();
  });
});

describe('guardSharedLinkAccess', () => {
  let link;
  beforeEach(() => {
    link = { expiredAt: new Date(Date.now() + 86400000) };
  });
  const guard = createGuardSharedLinkAccess({
    findUsers: findAccounts,
    findLink: async () => link,
  });
  const run = async (who, body, resourceType = ResourceType.SHARED_LINK) => {
    const req = { user: who, params: { resourceType, resourceId: 'link-1' }, body };
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await guard(req, res, next);
    return { res, next };
  };
  const viewer = (principal) => ({ ...principal, accessRoleId: VIEWER });

  it('lets a person who holds sharing grant a colleague and a role of the file the viewer’s access', async () => {
    const { next } = await run(ann, {
      updated: [viewer(user(B, 'Bob')), viewer(role('support')), viewer(role('USER'))],
      removed: [role('sales')],
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('refuses a role that does not hold sharing, with the capability named', async () => {
    const { res, next } = await run(bob, { updated: [] });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      code: 'CAPABILITY_NOT_GRANTED',
      capability: 'sharing',
    });
  });

  it.each([
    ['a group', { updated: [viewer(group('company'))] }],
    ['a role the tenant file does not declare', { updated: [viewer(role('leftover'))] }],
    ['a user id that is not an account id', { updated: [viewer(user('not-an-id', 'X'))] }],
    [
      'anything but the viewer’s access',
      {
        updated: [
          { ...user('b'.repeat(24), 'Bob'), accessRoleId: AccessRoleIds.SHARED_LINK_OWNER },
        ],
      },
    ],
  ])('refuses %s', async (_label, body) => {
    const { res, next } = await run(owner, body);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('OUTSIDE_ROSTER');
  });

  describe('a public link', () => {
    const body = { updated: [], public: true, publicAccessRoleId: VIEWER };
    let was;
    beforeEach(() => {
      was = process.env.ALLOW_SHARED_LINKS_PUBLIC;
    });
    afterEach(() => {
      if (was === undefined) {
        delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
      } else {
        process.env.ALLOW_SHARED_LINKS_PUBLIC = was;
      }
    });
    const granted = {
      ...TENANT,
      roles: TENANT.roles.map((r) =>
        r.name === 'sales' ? { ...r, grants: ['sharing', 'sharing.public'] } : r,
      ),
    };

    it('is refused to everyone, the owner included, while the installation has them off', async () => {
      delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
      process.env.TENANT_ACCESS = JSON.stringify(granted);
      for (const asker of [owner, ann]) {
        const { res, next } = await run(asker, body);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ code: 'PUBLIC_LINKS_OFF' });
      }
    });

    it('takes sharing.public where they are on, and only to be read', async () => {
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
      const without = await run(ann, body);
      expect(without.res.status).toHaveBeenCalledWith(403);
      expect(without.res.json).toHaveBeenCalledWith({
        code: 'CAPABILITY_NOT_GRANTED',
        capability: 'sharing.public',
      });
      process.env.TENANT_ACCESS = JSON.stringify(granted);
      expect((await run(ann, body)).next).toHaveBeenCalled();
      const asOwner = { ...body, publicAccessRoleId: AccessRoleIds.SHARED_LINK_OWNER };
      expect((await run(ann, asOwner)).res.status).toHaveBeenCalledWith(400);
    });

    it('is not granted to a link with no end ahead of it', async () => {
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
      process.env.TENANT_ACCESS = JSON.stringify(granted);
      const past = new Date(Date.now() - 1000);
      for (const stored of [{}, { expiredAt: past }, { closesAt: past }, null]) {
        link = stored;
        const { res, next } = await run(ann, body);
        expect(next).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ error: 'Bad Request', code: 'NO_EXPIRY' });
      }
    });

    it('stops counting when the switch goes off or the owner loses the right', async () => {
      const findOwner = async () => ann;
      const counts = () => honoursPublicGrant(ann.id, { findOwner });
      process.env.TENANT_ACCESS = JSON.stringify(granted);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
      expect(await counts()).toBe(true);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'false';
      expect(await counts()).toBe(false);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
      process.env.TENANT_ACCESS = JSON.stringify(TENANT);
      expect(await counts()).toBe(false);
    });

    it('knows an address an outsider cannot reach', () => {
      for (const url of [
        'http://localhost:3080',
        'https://vera.tail1234.ts.net',
        'https://10.1.2.3',
        'https://192.168.1.4',
        'https://100.100.1.1',
        'https://vera.acme.internal',
        'http://nas',
        'http://[::1]:3080',
      ]) {
        expect([url, access.isInternalAddress(url)]).toEqual([url, true]);
      }
      for (const url of ['https://vera.example.com', 'https://8.8.8.8', 'https://172.32.0.1']) {
        expect([url, access.isInternalAddress(url)]).toEqual([url, false]);
      }
    });
  });

  it.each([
    ['an account whose access has ended', GONE],
    ['the sync account', SYNC],
    ['an account no role lists', UNLISTED],
    ['an id that is no account of this head', 'c'.repeat(24)],
  ])('refuses a grant to %s, whatever else the request holds', async (_label, id) => {
    const { res, next } = await run(ann, {
      updated: [viewer(user(B, 'Bob')), viewer(user(id, 'X'))],
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('OUTSIDE_ROSTER');
    expect((await run(ann, { updated: [viewer(user(B, 'Bob'))] })).next).toHaveBeenCalled();
  });

  it('does not touch another resource, or a head with no tenant layer', async () => {
    const other = await run(bob, { updated: [viewer(group('company'))] }, ResourceType.AGENT);
    expect(other.next).toHaveBeenCalled();
    delete process.env.TENANT_ACCESS;
    expect((await run(bob, { updated: [viewer(group('company'))] })).next).toHaveBeenCalled();
  });
});

describe('guardSharedLinkAccess and guests', () => {
  const GUEST = '1'.repeat(24);
  const OTHERS_GUEST = '2'.repeat(24);
  const mine = new Set([GUEST]);
  const claimGuests = jest.fn(async ({ ids }) => ids.every((id) => mine.has(String(id))));
  const guard = createGuardSharedLinkAccess({ findUsers: findAccounts, claimGuests });
  const run = async (who, updated) => {
    const req = {
      user: who,
      params: { resourceType: ResourceType.SHARED_LINK, resourceId: 'link-1' },
      body: { updated },
    };
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await guard(req, res, next);
    return { res, next };
  };
  const viewer = (principal) => ({ ...principal, accessRoleId: VIEWER });
  beforeEach(() => claimGuests.mockClear());

  it('lets a person name a guest of their own, which is asked only for what the roster does not list, and for chats', async () => {
    const { next } = await run(ann, [viewer(user(B, 'Bob')), viewer(user(GUEST, 'Gwen'))]);
    expect(next).toHaveBeenCalledTimes(1);
    expect(claimGuests).toHaveBeenCalledTimes(1);
    expect(claimGuests).toHaveBeenCalledWith({ inviter: ann, ids: [GUEST], kind: 'chats' });
  });

  it('refuses another person’s guest, whatever else the request holds, and never asks about a person of the roster', async () => {
    const { res, next } = await run(ann, [
      viewer(user(B, 'Bob')),
      viewer(user(OTHERS_GUEST, 'Gus')),
    ]);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('OUTSIDE_ROSTER');
    expect((await run(ann, [viewer(user(B, 'Bob'))])).next).toHaveBeenCalled();
    expect(claimGuests).toHaveBeenCalledTimes(1);
  });

  it('refuses a guest to a person whose role holds sharing but not the capability to have guests: the claim says so', async () => {
    claimGuests.mockResolvedValueOnce(false);
    const { res } = await run(ann, [viewer(user(GUEST, 'Gwen'))]);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('isOwnerServing', () => {
  const find = (doc) => ({ findOwner: async () => doc });

  it('serves the links of an owner whose access stands and whose role holds sharing', async () => {
    expect(await isOwnerServing('x', find({ email: 'ann@example.com' }))).toBe(true);
    expect(await isOwnerServing('x', find({ email: 'owner@example.com' }))).toBe(true);
  });

  it('stops serving them when the owner’s access ended, or their role no longer holds sharing, or they are gone', async () => {
    expect(
      await isOwnerServing('x', find({ email: 'ann@example.com', accessEndedAt: new Date() })),
    ).toBe(false);
    expect(await isOwnerServing('x', find({ email: 'bob@example.com' }))).toBe(false);
    expect(await isOwnerServing('x', find(null))).toBe(false);
    expect(await isOwnerServing(undefined, find({ email: 'ann@example.com' }))).toBe(false);
  });

  it('serves everything on a head with no tenant layer', async () => {
    delete process.env.TENANT_ACCESS;
    expect(await isOwnerServing('x', find(null))).toBe(true);
  });
});

describe('the sharing capability', () => {
  it('is held by the owner, the admin role and a role that lists it, and by nobody else', () => {
    expect(access.canShareChats(owner)).toBe(true);
    expect(access.canShareChats({ email: 'boss@example.com' })).toBe(true);
    expect(access.canShareChats(ann)).toBe(true);
    expect(access.canShareChats(bob)).toBe(false);
    expect(access.canShareChats({ email: 'rando@example.com' })).toBe(false);
  });

  it('names the head roles a chat may be shared with: member, administrators and every declared role', () => {
    expect([...access.sharableRoleNames()].sort()).toEqual(['ADMIN', 'USER', 'sales', 'support']);
  });

  it('names the administrators’ role as the tenant file does', () => {
    expect(access.adminRoleName()).toBe('amministrazione-root');
    process.env.TENANT_ACCESS = JSON.stringify({ ...TENANT, roles: [] });
    expect(access.adminRoleName()).toBeNull();
  });

  it('reads the installation’s link lifetime, 30 days when it is missing or unreadable', () => {
    const was = process.env.TENANT_SHARE_EXPIRY_DAYS;
    try {
      delete process.env.TENANT_SHARE_EXPIRY_DAYS;
      expect(access.shareExpiryDays()).toBe(30);
      process.env.TENANT_SHARE_EXPIRY_DAYS = '7';
      expect(access.shareExpiryDays()).toBe(7);
      for (const bad of ['0', '400', 'soon', '2.5']) {
        process.env.TENANT_SHARE_EXPIRY_DAYS = bad;
        expect(access.shareExpiryDays()).toBe(30);
      }
    } finally {
      if (was === undefined) {
        delete process.env.TENANT_SHARE_EXPIRY_DAYS;
      } else {
        process.env.TENANT_SHARE_EXPIRY_DAYS = was;
      }
    }
  });
});

describe('guardSharedLinkAccess and projects', () => {
  const claimGuests = jest.fn(async () => true);
  const guard = createGuardSharedLinkAccess({
    findUsers: findAccounts,
    findLink: async () => null,
    claimGuests,
  });
  const put = async (body) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    await guard(
      {
        params: { resourceType: ResourceType.PROJECT, resourceId: '1'.repeat(24) },
        user: ann,
        body,
      },
      res,
      next,
    );
    return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0] };
  };
  const editor = { accessRoleId: AccessRoleIds.PROJECT_EDITOR };

  it('grants a colleague or a role of the file to read or edit', async () => {
    const answer = await put({
      updated: [
        user(B, 'Bob', editor),
        { ...role('USER'), accessRoleId: AccessRoleIds.PROJECT_VIEWER },
      ],
    });
    expect(answer.passed).toBe(true);
  });

  it('lets a person who lost the sharing grant take a project back, and do nothing else', async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const call = async (body) => {
      const next = jest.fn();
      await guard({ params: { resourceType: ResourceType.PROJECT }, user: bob, body }, res, next);
      return next.mock.calls.length === 1;
    };
    expect(await call({ updated: [], removed: [user(A, 'Ann')] })).toBe(true);
    expect(await call({ updated: [user(A, 'Ann', editor)], removed: [] })).toBe(false);
  });

  it('refuses anyone outside the roster, a guest of the asker included, and a public grant', async () => {
    expect((await put({ updated: [user(UNLISTED, 'Stranger', editor)] })).status).toBe(400);
    expect(claimGuests).not.toHaveBeenCalled();
    expect(
      (await put({ public: true, publicAccessRoleId: AccessRoleIds.PROJECT_VIEWER })).status,
    ).toBe(400);
  });
});
