const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  WorkspaceFilesError,
  isWorkspaceFilesConfigured,
  cleanPath,
  listFolder,
  readFileBytes,
  listTrash,
  moveEntry,
  deleteEntry,
  restoreItem,
  uploadFile,
} = require('~/server/services/workspaceFiles');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const { isPerson } = require('~/server/services/guestRole');

/**
 * Product patch: the Files page's data (docs/develop/head/files.md, "The Files page").
 *
 *   GET  /list?path=          a folder's entries; no path is the top, one folder per voice
 *   GET  /file?path=          one file's bytes, as an attachment (the page draws its preview from a blob)
 *   GET  /trash               the trashed items of every folder
 *   POST /move                { from, to }
 *   POST /delete              { path }: to the trash
 *   POST /restore             { id, voice }: a trashed item back where it was
 *   POST /upload?path=        a new file's bytes (up to 25 MiB) into a voice's folder
 *
 * The person is the verified session's, signed into the call to the workspace service (`services/workspaceFiles.js`): the browser names no user and no
 * voice of its own, and every name outside a route's allowlist is a 400 (a `userId` in a query or a body is never forwarded, never ignored). A path is
 * relative to the workspace (it starts with a voice's name) and is cleaned here and judged again by the service, which holds the person's folders. Errors
 * are codes, never text, and every answer is `no-store`. Anything else on `/api/workspace` is the app's own 404.
 */
const router = express.Router();

const ID = /^[A-Za-z0-9-]{1,64}$/;
const VOICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The route is bound to nothing when the deployment has no workspace, and says so. */
function requireConfigured(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!isWorkspaceFilesConfigured()) {
    return res.status(404).json({ code: 'WORKSPACE_NOT_CONFIGURED' });
  }
  return next();
}

const filesSection = requireSection('files');
/** Somebody only in a team holds no section: they have one folder of their own, which the service keeps them to (`person-http.mjs`). */
const section = (req, res, next) => (isPerson(req.user) ? next() : filesSection(req, res, next));

const gate = [requireJwtAuth, section, requireConfigured];

/** Whether `value` is an object holding no name outside `allowed`. */
const hasOnly = (value, allowed) =>
  value != null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => allowed.includes(name));

/** A path in the query: only `path`, once, and clean. `null` for anything else. */
function queryPath(query) {
  if (!hasOnly(query, ['path']) || (query.path !== undefined && typeof query.path !== 'string')) {
    return null;
  }
  return cleanPath(query.path);
}

function fail(res, error, what) {
  if (error instanceof WorkspaceFilesError) {
    return res.status(error.status).json({ code: error.code });
  }
  logger.error(`[workspace-files] ${what}: ${error?.message ?? error}`);
  return res.status(502).json({ code: 'WORKSPACE_UNAVAILABLE' });
}

/** What a browser may be told a file is: a page, a vector picture or a script is never served as itself from here. */
const SAFE_TYPE = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/;

router.get('/list', ...gate, async (req, res) => {
  const path = queryPath(req.query);
  if (path === null) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_PATH' });
  }
  try {
    res.json(await listFolder(req.user, path));
  } catch (error) {
    fail(res, error, 'could not list a folder');
  }
});

router.get('/file', ...gate, async (req, res) => {
  const path = queryPath(req.query);
  if (!path) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_PATH' });
  }
  try {
    const { buffer, type } = await readFileBytes(req.user, path);
    const served = type.split(';')[0].trim().toLowerCase();
    const name = path.split('/').pop();
    res.set({
      'Content-Type': SAFE_TYPE.test(served) ? served : 'application/octet-stream',
      'Content-Length': String(buffer.length),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.status(200).end(buffer);
  } catch (error) {
    fail(res, error, 'could not read a file');
  }
});

router.get('/trash', ...gate, async (req, res) => {
  if (!hasOnly(req.query, [])) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_QUERY' });
  }
  try {
    res.json(await listTrash(req.user));
  } catch (error) {
    fail(res, error, 'could not list the trash');
  }
});

/** The workspace service's own cap (`MAX_SAVE_BYTES`): a larger body is refused before it is read whole. */
const rawFile = express.raw({ type: () => true, limit: 25 * 1024 * 1024 });
const readUpload = (req, res, next) =>
  rawFile(req, res, (error) => {
    if (error == null) {
      return next();
    }
    return res
      .status(error.status ?? 400)
      .json({ code: error.status === 413 ? 'WORKSPACE_TOO_LARGE' : 'WORKSPACE_REFUSED' });
  });

router.post('/upload', ...gate, readUpload, async (req, res) => {
  const path = queryPath(req.query);
  if (!path) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_PATH' });
  }
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ code: 'WORKSPACE_REFUSED' });
  }
  try {
    res.json(await uploadFile(req.user, path, req.body));
  } catch (error) {
    fail(res, error, 'could not upload a file');
  }
});

router.post('/move', ...gate, async (req, res) => {
  const named = hasOnly(req.body, ['from', 'to']);
  const from = named ? cleanPath(req.body.from) : null;
  const to = named ? cleanPath(req.body.to) : null;
  if (!from || !to) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_PATH' });
  }
  try {
    res.json(await moveEntry(req.user, { from, to }));
  } catch (error) {
    fail(res, error, 'could not move a file');
  }
});

router.post('/delete', ...gate, async (req, res) => {
  const path = hasOnly(req.body, ['path']) ? cleanPath(req.body.path) : null;
  if (!path) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_PATH' });
  }
  try {
    res.json(await deleteEntry(req.user, { path }));
  } catch (error) {
    fail(res, error, 'could not delete a file');
  }
});

router.post('/restore', ...gate, async (req, res) => {
  const { id, voice } = req.body ?? {};
  const named = hasOnly(req.body, ['id', 'voice']);
  if (
    !named ||
    typeof id !== 'string' ||
    !ID.test(id) ||
    typeof voice !== 'string' ||
    !VOICE.test(voice)
  ) {
    return res.status(400).json({ code: 'INVALID_WORKSPACE_ITEM' });
  }
  try {
    res.json(await restoreItem(req.user, { id, voice }));
  } catch (error) {
    fail(res, error, 'could not restore an item');
  }
});

module.exports = router;
