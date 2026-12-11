const mockSkills = [];

jest.mock('@librechat/api', () => ({
  markPersonalSkillIds: jest.fn((ids) => ids),
  getDeploymentSkillRegistry: () => ({ list: () => mockSkills }),
}));
jest.mock('~/server/services/tenantAccess', () => ({ tenantActive: () => true }));
jest.mock('mongoose', () => ({}));

const { refuseDeploymentName, deploymentNameTaken } = require('./personal');

describe('a personal skill name and the deployment skills (LOR-920)', () => {
  beforeEach(() => {
    mockSkills.length = 0;
    mockSkills.push(
      { name: 'team-one', sourceMetadata: {} },
      { name: 'alice-private', sourceMetadata: { person: 'alice' } },
    );
  });

  it("refuses a built-in or team skill's name, and never another person's library skill name", async () => {
    const create = jest.fn(async (data) => data);
    const guarded = refuseDeploymentName(create);
    await expect(guarded({ name: 'team-one' })).rejects.toThrow('Skill validation failed');
    expect(deploymentNameTaken('alice-private')).toBe(false);
    await expect(guarded({ name: 'alice-private' })).resolves.toEqual({ name: 'alice-private' });
  });
});
