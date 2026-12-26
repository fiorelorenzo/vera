/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/file-storage.md.
 *
 * How many files each store holds, for the Settings service to refuse a change of store that would leave them behind: a file and a skill's bundled file keep the
 * source they were written to. Avatars are on this server on every installation, so they are not counted. A record of before upstream wrote a source is local.
 */
const { runAsSystem } = require('@librechat/data-schemas');
const { FileContext, FileSources } = require('librechat-data-provider');

const STORES = {
  local: { $in: [FileSources.local, null] },
  s3: FileSources.s3,
  azure_blob: FileSources.azure_blob,
};

/** @returns {Promise<{ local: number, s3: number, azure_blob: number }>} */
async function countFiles() {
  const { File, SkillFile } = require('~/db/models');
  return runAsSystem(async () => {
    const counts = await Promise.all(
      Object.entries(STORES).map(async ([store, source]) => {
        const [files, skillFiles] = await Promise.all([
          File.countDocuments({ source, context: { $ne: FileContext.avatar } }),
          SkillFile.countDocuments({ source }),
        ]);
        return [store, files + skillFiles];
      }),
    );
    return Object.fromEntries(counts);
  });
}

module.exports = { countFiles };
