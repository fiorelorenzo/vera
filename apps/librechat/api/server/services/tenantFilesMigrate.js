/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/file-storage.md.
 *
 * Moving the files an installation kept on its disk into the bucket its new file strategy names. Upstream has no migration: each file record keeps its own
 * source, so a changed strategy leaves every old file where it was. For each file record still `local` whose kind now goes to S3 (`getFileStrategy`; a kind the
 * tenant keeps on the host stays), in this order: the object is written under the key the head itself would have used (`<images|uploads>/<user id>/<name>`), its
 * size is read back from the bucket and compared with the file, the copies of the path that messages carry are rewritten, and only then the record. A run that
 * stops anywhere is run again: a record that is not rewritten yet is done again from the start. Nothing on disk is removed.
 *
 * Avatars (a person's, an agent's) are not moved: `fileStrategies.avatar` is `local` on every installation.
 */
const fs = require('fs');
const path = require('path');
const { FileSources, FileContext } = require('librechat-data-provider');

/** The kinds of record that are avatars: the avatar strategy, which stays on the host, serves them. */
const isAvatar = (file) => file.context === FileContext.avatar;

/** `/images/<user>/<name>` or `/uploads/<user>/<name>` (a cache-busting query aside) as `{ basePath, userId, fileName }`, else null. */
function parseLocalPath(filepath) {
  const [bare] = String(filepath ?? '').split('?');
  const m = /^\/(images|uploads)\/([^/]+)\/([^/]+)$/.exec(bare);
  if (!m || m[2] === '..' || m[3] === '..') {
    return null;
  }
  return { basePath: m[1], userId: m[2], fileName: m[3] };
}

/**
 * @param {object} deps
 * @param {import('mongoose').Model} deps.File
 * @param {import('mongoose').Model} deps.Message
 * @param {{ images: string, uploads: string }} deps.directories where `/images` and `/uploads` are on this machine
 * @param {(file: Record<string, any>) => string} deps.targetOf the strategy the head would use for this record today
 * @param {(args: { userId: string, basePath: string, fileName: string, buffer: Buffer, tenantId?: string }) => Promise<{ filepath: string, storageKey: string, storageRegion?: string }>} deps.store
 * @param {(storageKey: string) => Promise<number>} deps.sizeOf the bytes the bucket holds under a key
 * @param {boolean} [deps.dryRun]
 * @param {(line: string) => void} [deps.log]
 */
async function migrateFiles({
  File,
  Message,
  directories,
  targetOf,
  store,
  sizeOf,
  dryRun = false,
  log = () => {},
}) {
  const result = { moved: 0, kept: 0, failed: [] };
  const cursor = File.find({ source: { $in: [FileSources.local, null] } })
    .lean()
    .cursor();

  for await (const file of cursor) {
    const at = parseLocalPath(file.filepath);
    if (!at || isAvatar(file) || targetOf(file) !== FileSources.s3) {
      result.kept += 1;
      continue;
    }
    const local = path.join(directories[at.basePath], at.userId, at.fileName);
    try {
      const { size } = await fs.promises.stat(local);
      if (dryRun) {
        result.moved += 1;
        continue;
      }
      const stored = await store({
        ...at,
        buffer: await fs.promises.readFile(local),
        tenantId: file.tenantId,
      });
      const held = await sizeOf(stored.storageKey);
      if (held !== size) {
        throw new Error(`the bucket holds ${held} bytes and the file has ${size}`);
      }
      await rewriteMessages(Message, file, stored);
      await File.updateOne(
        { _id: file._id },
        { $set: { source: FileSources.s3, ...stored } },
        { timestamps: false },
      );
      result.moved += 1;
      log(`moved ${file.filepath}`);
    } catch (error) {
      result.failed.push({ file_id: file.file_id, filepath: file.filepath, why: error.message });
      log(`failed ${file.filepath}: ${error.message}`);
    }
  }
  return result;
}

/** A message carries its own copy of a file's path (`files`, and `attachments` for what a tool made): each is given the new one. */
async function rewriteMessages(Message, file, stored) {
  for (const list of ['files', 'attachments']) {
    const set = { [`${list}.$[file].source`]: FileSources.s3 };
    for (const [key, value] of Object.entries(stored)) {
      set[`${list}.$[file].${key}`] = value;
    }
    await Message.updateMany(
      { user: String(file.user), [`${list}.file_id`]: file.file_id },
      { $set: set },
      { arrayFilters: [{ 'file.file_id': file.file_id }], timestamps: false },
    );
  }
}

module.exports = { migrateFiles, parseLocalPath };
