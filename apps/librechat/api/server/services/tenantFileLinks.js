/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/file-storage.md.
 *
 * With the files in an S3 bucket (`fileStrategy: s3`), the `filepath` the head stores in a message's `files` and `attachments` is a presigned URL that
 * lives `S3_URL_EXPIRY_SECONDS`. The head re-signs it for the file list, a person's avatar and an agent's avatar, and nowhere else, so a picture a tool made
 * (a generated image, a chart the sandbox sent) is drawn from a link that is dead by the time the chat is opened again. Re-signing is local work, a signature
 * and no call to S3, so a message read gives the files in it a new link and the stored one is left as it was.
 *
 * A presigned link is a bearer URL: whoever holds it reads the object until it ends, whatever happens to the person it was made for. So a link is made only
 * where the person has already been checked as the owner of what they read, and never by a serializer a viewer who lost access could reach:
 *
 *   - the caller is a route that reads the requester's OWN messages (the queries carry `user: req.user.id`); a shared chat is not one, its files are streamed
 *     by the head through the share route and a revoked share or an owner who lost access answers "not found" before anything is read;
 *   - the requester is passed in and refused when their access has ended (the bearer strategies already refuse them; this is the second lock);
 *   - a file is re-signed only when the user id in its key (`<kind>/<user id>/<name>`, whatever the kind: `images`, `uploads`) is the requester's, so a row
 *     that carries someone else's file (a copy, a fork, a leaked record) gets no link.
 *
 * With the tenant layer inactive (plain upstream) this is the identity.
 */
const { FileSources } = require('librechat-data-provider');
const { isAccessEnded } = require('./accessEnded');
const { tenantActive } = require('./tenantAccess');

/** Ten years, in seconds: `needsRefresh` treats every link that ends within the buffer as stale, so a link is made on every read. */
const ALWAYS_REFRESH_SECONDS = 10 * 365 * 24 * 60 * 60;

/** Whether `file` is stored in the bucket and has a link to refresh. */
const isBucketFile = (file) =>
  file != null &&
  file.source === FileSources.s3 &&
  typeof file.filepath === 'string' &&
  file.filepath !== '';

/** The head's own re-sign (`refreshS3Url`): a new signature on the same object, the stored link when it cannot. Loaded on use: `@librechat/api` is large. */
const refreshLink = (file) => require('@librechat/api').refreshS3Url(file, ALWAYS_REFRESH_SECONDS);

/** The user id in the key of `file` (`<kind>/<user id>/<name>`, from `storageKey` or the stored link), or `undefined`. */
const ownerOfFile = (file) => {
  const { parseS3Key, extractKeyFromS3Url } = require('@librechat/api');
  const key = file.storageKey || extractKeyFromS3Url(file.filepath);
  return key ? parseS3Key(key)?.userId : undefined;
};

/**
 * @param {Array<Record<string, any>> | undefined} list `files` or `attachments` of a message
 * @param {(file: Record<string, any>) => boolean} mine whether the file is the requester's own
 * @param {(file: Record<string, any>) => Promise<string>} refresh
 * @returns {Promise<Array<Record<string, any>> | undefined>} `list` itself when nothing in it is to be re-signed
 */
async function resignList(list, mine, refresh) {
  const due = (file) => isBucketFile(file) && mine(file);
  if (!Array.isArray(list) || !list.some(due)) {
    return list;
  }
  return Promise.all(
    list.map(async (file) => (due(file) ? { ...file, filepath: await refresh(file) } : file)),
  );
}

/**
 * The requester's own messages with a fresh link on every file of theirs that is in the bucket. A message with none is returned as it is.
 * @param {Array<Record<string, any>>} messages what the route read for `user`
 * @param {{ id?: string, accessEndedAt?: unknown } | undefined} user the signed-in person who asked
 * @param {{ refresh?: (file: Record<string, any>) => Promise<string>, ownerOf?: (file: Record<string, any>) => string | undefined }} [deps]
 */
async function resignMessageFiles(
  messages,
  user,
  { refresh = refreshLink, ownerOf = ownerOfFile } = {},
) {
  if (!tenantActive() || !Array.isArray(messages) || !user?.id || isAccessEnded(user)) {
    return messages;
  }
  const requester = String(user.id);
  const mine = (file) => ownerOf(file) === requester;
  return Promise.all(
    messages.map(async (message) => {
      if (message == null) {
        return message;
      }
      const [files, attachments] = await Promise.all([
        resignList(message.files, mine, refresh),
        resignList(message.attachments, mine, refresh),
      ]);
      if (files === message.files && attachments === message.attachments) {
        return message;
      }
      return {
        ...message,
        ...(files !== message.files ? { files } : {}),
        ...(attachments !== message.attachments ? { attachments } : {}),
      };
    }),
  );
}

/** Whether `avatar` is a link (an `http(s)` URL, as a person's avatar in the bucket is) and not a path of this server, as an avatar kept on the host is. */
const isBucketLink = (avatar) => typeof avatar === 'string' && /^https?:\/\//i.test(avatar);

module.exports = { resignMessageFiles, isBucketLink };
