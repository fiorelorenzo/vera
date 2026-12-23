jest.mock('~/db/models', () => ({
  File: { countDocuments: jest.fn() },
  SkillFile: { countDocuments: jest.fn() },
}));

const { File, SkillFile } = require('~/db/models');
const { countFiles } = require('./tenantFileCounts');

test('a skill file counts with the files, a record with no source counts as on this server, and avatars do not count', async () => {
  File.countDocuments.mockImplementation(async (query) => (query.source === 's3' ? 2 : 5));
  SkillFile.countDocuments.mockImplementation(async (query) => (query.source === 's3' ? 1 : 0));

  await expect(countFiles()).resolves.toEqual({ local: 5, s3: 3, azure_blob: 5 });

  expect(File.countDocuments).toHaveBeenCalledWith({
    source: { $in: ['local', null] },
    context: { $ne: 'avatar' },
  });
});
