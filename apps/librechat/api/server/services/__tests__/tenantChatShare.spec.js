const { AccessRoleIds, PrincipalType, ResourceType } = require('librechat-data-provider');
const { rosterSearch, guardSharedLinkAccess } = require('../tenantChatShare');
const access = require('../tenantAccess');

const TENANT = {
  owner: 'owner@example.com',
  member: { grants: [] },
  roles: [
    { name: 'root', admin: true, members: ['boss@example.com'], grants: [] },
    { name: 'sales', admin: false, members: ['ann@example.com'], grants: ['sharing'] },
    { name: 'support', admin: false, members: ['bob@example.com'], grants: [] },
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

describe('rosterSearch', () => {
  const found = [
    user('a'.repeat(24), 'Ann'),
    user('d'.repeat(24), 'Gone'),
    role('sales'),
    role('support'),
    role('USER'),
    role('ADMIN'),
    role('leftover'),
    group('everyone-at-the-company'),
  ];
  const search = jest.fn(async (_q, _limit, types) =>
    found.filter((p) => (types ?? []).includes(p.type)),
  );
  const findUsers = jest.fn(async () => [{ _id: 'd'.repeat(24) }]);

  beforeEach(() => jest.clearAllMocks());

  it('offers the installation’s accounts whose access has not ended and the roles of the tenant file, never a group or a leftover role', async () => {
    const results = await rosterSearch(search, { findUsers })('a', 10, [
      PrincipalType.USER,
      PrincipalType.GROUP,
      PrincipalType.ROLE,
    ]);

    expect(search).toHaveBeenCalledWith('a', 10, [PrincipalType.USER, PrincipalType.ROLE]);
    expect(results.map((p) => p.name)).toEqual(['Ann', 'sales', 'support', 'USER', 'ADMIN']);
    expect(findUsers).toHaveBeenCalledWith(
      { _id: { $in: ['a'.repeat(24), 'd'.repeat(24)] }, accessEndedAt: { $ne: null } },
      '_id',
    );
  });

  it('answers nothing, without searching, when only groups were asked for', async () => {
    expect(await rosterSearch(search, { findUsers })('a', 10, [PrincipalType.GROUP])).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('is the plain search when the tenant layer is off', async () => {
    delete process.env.TENANT_ACCESS;
    const results = await rosterSearch(search, { findUsers })('a', 10, [PrincipalType.GROUP]);
    expect(results.map((p) => p.name)).toEqual(['everyone-at-the-company']);
    expect(findUsers).not.toHaveBeenCalled();
  });
});

describe('guardSharedLinkAccess', () => {
  const run = (who, body, resourceType = ResourceType.SHARED_LINK) => {
    const req = { user: who, params: { resourceType, resourceId: 'link-1' }, body };
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    guardSharedLinkAccess(req, res, next);
    return { res, next };
  };
  const viewer = (principal) => ({ ...principal, accessRoleId: VIEWER });

  it('lets a person who holds sharing grant a colleague and a role of the file the viewer’s access', () => {
    const { next } = run(ann, {
      updated: [viewer(user('b'.repeat(24), 'Bob')), viewer(role('support')), viewer(role('USER'))],
      removed: [role('sales')],
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('refuses a role that does not hold sharing, with the capability named', () => {
    const { res, next } = run(bob, { updated: [] });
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
    ['a public link', { updated: [], public: true, publicAccessRoleId: VIEWER }],
  ])('refuses %s', (_label, body) => {
    const { res, next } = run(owner, body);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('OUTSIDE_ROSTER');
  });

  it('does not touch another resource, or a head with no tenant layer', () => {
    expect(
      run(bob, { updated: [viewer(group('company'))] }, ResourceType.AGENT).next,
    ).toHaveBeenCalled();
    delete process.env.TENANT_ACCESS;
    expect(run(bob, { updated: [viewer(group('company'))] }).next).toHaveBeenCalled();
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
