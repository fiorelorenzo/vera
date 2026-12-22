/**
 * TENANT-ONLY. Run inside the head's container by `veractl files migrate`: moves the files on this host into the bucket (`tenantFilesMigrate.js`).
 * Prints one `VERA_RESULT {json}` line.
 */
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { HeadObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { runAsSystem } = require('@librechat/data-schemas');
const { FileSources } = require('librechat-data-provider');
const { initializeS3, getStorageMetadata } = require('@librechat/api');
const connect = require('./connect');

async function main() {
  await connect();
  const { File, Message, SkillFile, SharedLink } = require('~/db/models');
  const paths = require('~/config/paths');
  const { getAppConfig } = require('~/server/services/Config');
  const { getFileStrategy } = require('~/server/utils/getFileStrategy');
  const { getStrategyFunctions } = require('~/server/services/Files/strategies');
  const { migrateFiles } = require('~/server/services/tenantFilesMigrate');

  const appConfig = await getAppConfig({ baseOnly: true });
  const { saveBuffer } = getStrategyFunctions(FileSources.s3);
  const s3 = initializeS3();
  const result = await runAsSystem(() =>
    migrateFiles({
      File,
      Message,
      SkillFile,
      SharedLink,
      directories: { images: paths.imageOutput, uploads: paths.uploads },
      targetOf: (file) =>
        getFileStrategy(appConfig, {
          isImage: String(file.type ?? '').startsWith('image/'),
          context: file.context,
        }),
      remove: async (Key) => {
        await s3.send(new DeleteObjectCommand({ Bucket: process.env.AWS_BUCKET_NAME, Key }));
      },
      store: async ({ userId, basePath, fileName, buffer, tenantId }) => {
        const filepath = await saveBuffer({ userId, basePath, fileName, buffer, tenantId });
        return { filepath, ...getStorageMetadata({ filepath, source: FileSources.s3 }) };
      },
      sizeOf: async (Key) =>
        (await s3.send(new HeadObjectCommand({ Bucket: process.env.AWS_BUCKET_NAME, Key })))
          .ContentLength,
      dryRun: process.argv.includes('--dry-run'),
      log: (line) => console.log(line),
    }),
  );
  console.log(`VERA_RESULT ${JSON.stringify(result)}`);
  process.exit(result.failed.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
