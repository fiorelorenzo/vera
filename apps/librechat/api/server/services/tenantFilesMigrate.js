/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/file-storage.md.
 *
 * Moving the files an installation kept on its disk into the bucket its new file strategy names. Upstream has no migration: each record keeps its own source, so a
 * changed strategy leaves every old file where it was. Three kinds of record name a file of the disk: a file, a skill's bundled file and a shared link's own
 * snapshot of a file. For each one still `local` whose kind now goes to S3 (`getFileStrategy`; a kind the tenant keeps on the host stays), in this order: the
 * object is written under the key the head itself would have used (`<images|uploads>/<user id>/<name>`), its size is read back from the bucket and compared with
 * the file, the copies of the path that messages and shared links carry are rewritten, and only then the record. A run that stops anywhere is run again: a record
 * that is not rewritten yet is done again from the start. Nothing on disk is removed.
 *
 * Avatars (a person's, an agent's) are not moved: `fileStrategies.avatar` is `local` on every installation.
 */
const fs = require('fs');
const path = require('path');
const { FileSources, FileContext } = require('librechat-data-provider');
const { resolveLocalFile } = require('@librechat/api');

/** The kinds of record that are avatars: the avatar strategy, which stays on the host, serves them. */
const isAvatar = (file) => file.context === FileContext.avatar;

/** A record still on this host: upstream's older ones carry no source at all. */
const ON_HOST = { $in: [FileSources.local, null] };

/** `/images/<user>/<name>` or `/uploads/<user>/<name>` (a cache-busting query aside) as `{ basePath, userId, urlName }`, else null. */
function parseLocalPath(filepath) {
  const [bare] = String(filepath ?? '').split('?');
  const m = /^\/(images|uploads)\/([^/]+)\/([^/]+)$/.exec(bare);
  if (!m || m[2] === '..' || m[3] === '..') {
    return null;
  }
  return { basePath: m[1], userId: m[2], urlName: m[3] };
}

/**
 * @param {object} deps
 * @param {import('mongoose').Model} deps.File
 * @param {import('mongoose').Model} deps.Message
 * @param {import('mongoose').Model} deps.SkillFile
 * @param {import('mongoose').Model} deps.SharedLink
 * @param {{ images: string, uploads: string }} deps.directories where `/images` and `/uploads` are on this machine
 * @param {(file: { type?: string, context?: string }) => string} deps.targetOf the strategy the head would use for this record today
 * @param {(args: { userId: string, basePath: string, fileName: string, buffer: Buffer, tenantId?: string }) => Promise<{ filepath: string, storageKey: string, storageRegion?: string }>} deps.store
 * @param {(storageKey: string) => Promise<number>} deps.sizeOf the bytes the bucket holds under a key
 * @param {(storageKey: string) => Promise<void>} deps.remove takes an object out of the bucket
 * @param {boolean} [deps.dryRun]
 * @param {(line: string) => void} [deps.log]
 */
async function migrateFiles({
  File,
  Message,
  SkillFile,
  SharedLink,
  directories,
  targetOf,
  store,
  sizeOf,
  remove,
  dryRun = false,
  log = () => {},
}) {
  const result = { moved: 0, kept: 0, failed: [] };
  /** Disk path → what the bucket holds for it: a skill file or a shared link can name the object a file record already moved. */
  const done = new Map();

  /** Moves one record's object and hands what was stored to `record`, which rewrites whatever names it. */
  async function move(source, record) {
    const { file_id, filepath, context, tenantId } = source;
    const at = parseLocalPath(filepath);
    if (!at || context === FileContext.avatar || targetOf(source) !== FileSources.s3) {
      result.kept += 1;
      return;
    }
    try {
      const local = await resolveLocalFile(directories[at.basePath], `${at.userId}/${at.urlName}`);
      let stored = done.get(local);
      if (!stored) {
        const { size } = await fs.promises.stat(local);
        if (dryRun) {
          done.set(local, true);
          result.moved += 1;
          return;
        }
        /* A bucket key takes no backslash, which a disk name can hold. */
        const fileName = path.basename(local).replace(/\\/g, '_');
        stored = await store({
          basePath: at.basePath,
          userId: at.userId,
          fileName,
          buffer: await fs.promises.readFile(local),
          tenantId,
        });
        const held = await sizeOf(stored.storageKey);
        if (held !== size) {
          throw new Error(`the bucket holds ${held} bytes and the file has ${size}`);
        }
        done.set(local, stored);
      }
      if (dryRun) {
        return;
      }
      if (!(await record(stored))) {
        /* Deleted while it was being moved: nothing names the object. */
        await remove(stored.storageKey);
        done.delete(local);
        return;
      }
      result.moved += 1;
      log(`moved ${filepath}`);
    } catch (error) {
      result.failed.push({ file_id, filepath, why: error.message });
      log(`failed ${filepath}: ${error.message}`);
    }
  }

  for await (const file of File.find({ source: ON_HOST }).lean().cursor()) {
    await move(file, async (stored) => {
      await rewriteCopies({ Message, SharedLink }, file, stored);
      const { matchedCount } = await File.updateOne(
        { _id: file._id },
        { $set: { source: FileSources.s3, ...stored } },
        { timestamps: false },
      );
      return matchedCount > 0;
    });
  }

  for await (const file of SkillFile.find({ source: ON_HOST }).lean().cursor()) {
    const skillFile = { ...file, type: file.mimeType, context: FileContext.skill_file };
    await move(skillFile, async (stored) => {
      const { matchedCount } = await SkillFile.updateOne(
        { _id: file._id, filepath: file.filepath },
        { $set: { source: FileSources.s3, ...stored } },
        { timestamps: false },
      );
      return matchedCount > 0;
    });
  }

  /* What a shared link still names on the disk: a copy of a file whose own record is gone. */
  const onHost = { fileSnapshots: { $elemMatch: { source: ON_HOST, filepath: { $ne: null } } } };
  for await (const share of SharedLink.find(onHost).lean().cursor()) {
    for (const snapshot of share.fileSnapshots) {
      if ((snapshot.source ?? FileSources.local) !== FileSources.local || !snapshot.filepath) {
        continue;
      }
      await move(snapshot, async (stored) => {
        const { matchedCount } = await SharedLink.updateOne(
          { _id: share._id },
          { $set: copyOf('fileSnapshots', stored) },
          { arrayFilters: [{ 'file.filepath': snapshot.filepath }], timestamps: false },
        );
        return matchedCount > 0;
      });
    }
  }
  return result;
}

/** The fields an embedded copy of a record takes; `file` is the name the array filter gives it. */
function copyOf(list, stored) {
  const set = { [`${list}.$[file].source`]: FileSources.s3 };
  for (const [key, value] of Object.entries(stored)) {
    set[`${list}.$[file].${key}`] = value;
  }
  return set;
}

/** A message carries its own copy of a file's path (`files`, and `attachments` for what a tool made), and so does a shared link: each is given the new one. */
async function rewriteCopies({ Message, SharedLink }, file, stored) {
  const options = { arrayFilters: [{ 'file.file_id': file.file_id }], timestamps: false };
  for (const list of ['files', 'attachments']) {
    await Message.updateMany(
      { user: String(file.user), [`${list}.file_id`]: file.file_id },
      { $set: copyOf(list, stored) },
      options,
    );
  }
  await SharedLink.updateMany(
    { 'fileSnapshots.file_id': file.file_id },
    { $set: copyOf('fileSnapshots', stored) },
    options,
  );
}

module.exports = { migrateFiles, parseLocalPath };
