/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/file-storage.md.
 *
 * Azure Blob with a private container (`AZURE_STORAGE_PUBLIC_ACCESS` other than `true`, which is what an installation renders). Upstream stores a blob's own URL,
 * which only a public container answers. Here a file is recorded under a path of the head instead, `/<images|uploads>/<user id>/<name>`, and read through it: a
 * picture or an avatar by `/images/…`, behind the same check of who is asking as a file on the host, and a document by the download route. No link is signed, so
 * none expires or outlives a revoked access, and Managed Identity needs no delegation key.
 */
const path = require('path');
const { pipeline } = require('stream');
const mime = require('mime');
const { logger } = require('@librechat/data-schemas');
const { getAzureContainerClient, getSafeErrorMetadata } = require('@librechat/api');

/** Whether the container is private. Read at each call, so a test can set it. */
const isPrivateContainer = () =>
  (process.env.AZURE_STORAGE_PUBLIC_ACCESS ?? 'true').toLowerCase() !== 'true';

/** What a record keeps for the blob `blobPath` of a private container: a path of the head. */
const headPath = (blobPath) => `/${blobPath.split('/').map(encodeURIComponent).join('/')}`;

/** The blob a head path names (a cache-busting query aside), or null for a URL or a path that climbs. */
function blobPathOfHeadPath(filepath) {
  if (typeof filepath !== 'string' || !filepath.startsWith('/') || filepath.startsWith('//')) {
    return null;
  }
  let segments;
  try {
    segments = filepath.split('?')[0].slice(1).split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  return segments.some((part) => part === '' || part === '.' || part === '..' || /[/\\]/.test(part))
    ? null
    : segments.join('/');
}

/**
 * The `/images` route's last step: the picture is not a file of this host, so it is the container's. The request has already been authorised for this path
 * (`validateImageRequest`, mounted before the route).
 */
async function serveBlobImage(req, res, next) {
  if (!isPrivateContainer() || !['GET', 'HEAD'].includes(req.method)) {
    return next();
  }
  const blobPath = blobPathOfHeadPath(`/images${req.path}`);
  if (blobPath === null) {
    return next();
  }
  try {
    const containerClient = await getAzureContainerClient();
    if (!containerClient) {
      return next();
    }
    const blob = await containerClient.getBlockBlobClient(blobPath).download();
    res.setHeader(
      'Content-Type',
      mime.getType(path.extname(blobPath)) ?? 'application/octet-stream',
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (blob.contentLength != null) {
      res.setHeader('Content-Length', blob.contentLength);
    }
    if (req.method === 'HEAD') {
      blob.readableStreamBody?.destroy();
      return res.end();
    }
    /* `pipeline`, so a browser that drops the request also ends the read from the container. */
    pipeline(blob.readableStreamBody, res, () => {});
  } catch (error) {
    if (error?.statusCode !== 404) {
      logger.error('[serveBlobImage] Error reading a picture:', getSafeErrorMetadata(error));
    }
    return next();
  }
}

module.exports = { isPrivateContainer, headPath, blobPathOfHeadPath, serveBlobImage };
