const mockAcl = jest.fn((req, res, next) => next());
const mockDeployment = new Map();

jest.mock('./canAccessResource', () => ({ canAccessResource: () => mockAcl }));
jest.mock('~/models', () => ({ getSkillById: jest.fn() }));
jest.mock('@librechat/api', () => ({
  getDeploymentSkillById: (id) => mockDeployment.get(id) ?? null,
}));
jest.mock('librechat-data-provider', () => ({
  ResourceType: { SKILL: 'skill' },
  PermissionBits: { VIEW: 1, EDIT: 2 },
}));

const { canAccessSkillResource } = require('./canAccessSkillResource');

const ACCESS = {
  owner: 'owner@example.com',
  member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['skills'] },
  roles: [{ name: 'root', admin: true, members: ['boss@example.com'], grants: [] }],
};

function run(email, id) {
  const req = { params: { id }, user: { id: 'x', email } };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  canAccessSkillResource({ requiredPermission: 1 })(req, res, next);
  return { req, res, next };
}

describe('canAccessSkillResource and the owner-only deployment skills', () => {
  beforeEach(() => {
    mockDeployment.clear();
    mockDeployment.set('learned', { _id: 'learned', sourceMetadata: { ownerOnly: true } });
    mockDeployment.set('product', { _id: 'product', sourceMetadata: {} });
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('answers not found to a member who asks for a learned skill, even one with the skills section', () => {
    const { res, next } = run('member@example.com', 'learned');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('lets the owner and an administrator read it, and a member read a product skill', () => {
    expect(run('owner@example.com', 'learned').next).toHaveBeenCalled();
    expect(run('boss@example.com', 'learned').next).toHaveBeenCalled();
    expect(run('member@example.com', 'product').next).toHaveBeenCalled();
  });
});

describe('canAccessSkillResource and personal skills (LOR-708)', () => {
  const { getSkillById } = require('~/models');
  const SKILL = { _id: 'abc', author: 'u-author' };
  beforeEach(() => {
    mockDeployment.clear();
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    getSkillById.mockResolvedValue(SKILL);
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  async function runAs(user, permission = 1) {
    const req = { params: { id: 'abc' }, user };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    canAccessSkillResource({ requiredPermission: permission })(req, res, next);
    await new Promise((r) => setImmediate(r));
    return { res, next };
  }

  // the ACL returns early for an administrator, without resourceInfo
  it('lets an administrator author read and delete their own skill', async () => {
    for (const permission of [1, 4]) {
      const { next, res } = await runAs({ id: 'u-author', email: 'boss@example.com' }, permission);
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith();
    }
  });

  it('answers not found to an administrator who is not the author', async () => {
    const { next, res } = await runAs({ id: 'u-other', email: 'boss@example.com' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('lets a non-admin author through and refuses a non-admin who is not', async () => {
    mockAcl.mockImplementationOnce((req, res, next) => {
      req.resourceAccess = { resourceInfo: SKILL };
      next();
    });
    expect(
      (await runAs({ id: 'u-author', email: 'member@example.com' })).next,
    ).toHaveBeenCalledWith();
    mockAcl.mockImplementationOnce((req, res, next) => {
      req.resourceAccess = { resourceInfo: SKILL };
      next();
    });
    expect(
      (await runAs({ id: 'u-x', email: 'member@example.com' })).res.status,
    ).toHaveBeenCalledWith(404);
  });
});

describe("canAccessSkillResource and another person's library skill (LOR-920)", () => {
  const run2 = (userId, id, requiredPermission) => {
    const req = { params: { id }, user: { id: userId, email: 'boss@example.com' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    canAccessSkillResource({ requiredPermission })(req, res, next);
    return { res, next };
  };
  beforeEach(() => {
    mockDeployment.clear();
    mockDeployment.set('theirs', { _id: 'theirs', sourceMetadata: { person: 'alice' } });
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  });
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it('answers 404, never 403, to anyone but the person, an administrator and any permission included', () => {
    for (const permission of [1, 2]) {
      const { res, next } = run2('bob', 'theirs', permission);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
    }
    expect(run2('not a key!', 'theirs', 1).res.status).toHaveBeenCalledWith(404);
  });

  it('lets the person read their own library skill, and still refuses to write it here', () => {
    expect(run2('Alice', 'theirs', 1).next).toHaveBeenCalled();
    expect(run2('alice', 'theirs', 2).res.status).toHaveBeenCalledWith(403);
  });
});
