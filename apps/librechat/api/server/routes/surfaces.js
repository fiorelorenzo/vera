/**
 * TENANT-ONLY. What a surface of the card language asks the head for (docs/develop/decisions.md, "Data goes by reference"): the values its
 * references point at, and its remote pictures, both for the signed-in person only. The rules are `@librechat/api`'s `surfaces/`;
 * this file says where the person's own data is.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { readRefs } = require('librechat-data-provider');
const {
  createPersonLimit,
  createPictureRule,
  createPictureSiteHandlers,
  pictureSitesOf,
  createDriveReader,
  DRIVE_EXTRA_CALLS,
  DRIVE_THUMBNAIL_TOOL,
  fetchSurfaceImage,
  hostListed,
  offerThumbnails,
  readThumbnail,
  resolveSurfaceRefs,
  UnlistedRedirectError,
  GenerationJobManager,
} = require('@librechat/api');
const { getMCPServersRegistry } = require('~/config');
const { requireJwtAuth } = require('~/server/middleware');
const { canReachConnector, canSee, isGoogleServer } = require('~/server/services/tenantAccess');
const { readManifest } = require('~/server/services/publishedArtifacts');
const { cleanPath, listFolder } = require('~/server/services/workspaceFiles');
const { approvalOf, invokeTool } = require('~/server/services/tenantMcpCall');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

const router = express.Router();

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_URL_CHARS = 2000;
const DRIVE_TIMEOUT_MS = 15_000;

const loadsByItself = createPictureRule();
const readDrive = createDriveReader();
const takePlace = createPersonLimit();
const sites = createPictureSiteHandlers(db);

/** The hosts an operator listed for a server; a server a person added themselves lists none. */
async function imageHostsOf(server, userId) {
  const config = await getMCPServersRegistry().getServerConfig(server, userId);
  return config == null || config.source === 'user' ? undefined : config.imageHosts;
}

/**
 * The person's Google server of that name, as they reach it: what their tool policy says of a call and the call itself, which
 * answers the tool's text or null. Null for a connector the person's role does not reach (another person's account included), one
 * that is not Google's, or none.
 */
async function googleServerOf(req, server) {
  if (!canReachConnector(req.user, server) || !isGoogleServer(server)) {
    return null;
  }
  const config = await getMCPServersRegistry().getServerConfig(server, req.user.id);
  if (config == null) {
    return null;
  }
  /* TENANT-ONLY: the user id, so every role they hold has its say (tenant/rolesHeld.ts). */
  const appConfig =
    req.config ?? (await getAppConfig({ role: req.user.role, userId: req.user.id }));
  return {
    decide: approvalOf(appConfig?.endpoints?.agents?.toolApproval, server),
    call: async (tool, args) => {
      const raw = await invokeTool({
        req: { user: req.user, config: appConfig },
        server,
        config,
        tool,
        args,
        signal: AbortSignal.timeout(DRIVE_TIMEOUT_MS),
      }).catch(() => null);
      const text = raw?.isError ? null : raw?.content?.find((part) => part.type === 'text')?.text;
      return typeof text === 'string' ? text : null;
    },
  };
}

/** The person's own view of one conversation: its stored messages, the running turn, the held calls, their files and artifacts. */
function sourcesFor(req, conversationId, drawing = { extra: DRIVE_EXTRA_CALLS }) {
  const userId = req.user.id;
  const ownJob = async () => {
    const job = await GenerationJobManager.getJob(conversationId);
    const mine =
      job?.metadata?.userId === userId &&
      (job.metadata.tenantId == null || job.metadata.tenantId === req.user.tenantId);
    return mine ? job : null;
  };
  return {
    messages: async () =>
      (await db.getMessages({ conversationId, user: userId }, 'content attachments')) ?? [],
    liveContent: async () => {
      if ((await ownJob()) == null) {
        return [];
      }
      const state = await GenerationJobManager.getResumeState(conversationId);
      return state?.aggregatedContent ?? [];
    },
    pendingCalls: async () => {
      const job = await ownJob();
      const payload = job?.metadata?.pendingAction?.payload;
      if (job?.status !== 'requires_action' || payload?.type !== 'tool_approval') {
        return [];
      }
      return payload.action_requests.map((request) => ({
        id: request.tool_call_id,
        args: request.arguments,
      }));
    },
    file: async (fileId) => {
      const [file] = (await db.getFiles({ file_id: fileId, user: userId })) ?? [];
      if (file == null) {
        return null;
      }
      const local = file.type?.startsWith('image/') && file.filepath?.startsWith('/images/');
      return {
        name: file.filename,
        type: file.type,
        bytes: file.bytes,
        ...(local && { image: file.filepath }),
      };
    },
    workspace: async (path) => {
      const clean = canSee(req.user, 'files') ? cleanPath(path) : null;
      if (!clean) {
        return null;
      }
      const at = clean.lastIndexOf('/');
      const folder = clean.slice(0, Math.max(at, 0));
      const name = clean.slice(at + 1);
      /** A folder or a file the person cannot reach, or no workspace at all, is simply not found. */
      const listing = await listFolder(req.user, folder).catch(() => null);
      const entry = listing?.entries?.find((item) => item.type === 'file' && item.name === name);
      if (entry == null) {
        return null;
      }
      const encoded = folder.split('/').filter(Boolean).map(encodeURIComponent).join('/');
      return {
        name,
        bytes: entry.size,
        url: `/files${encoded && `/${encoded}`}?open=${encodeURIComponent(name)}`,
      };
    },
    drive: async (fileId, server) => {
      const google = await googleServerOf(req, server);
      if (google == null) {
        return null;
      }
      return readDrive(drawing, `${userId}:${server}:${fileId}`, fileId, async (tool, args) =>
        (await google.decide(tool, args)) === 'allow' ? google.call(tool, args) : null,
      );
    },
    artifact: async (slug) => {
      const manifest = canSee(req.user, 'artifacts') ? await readManifest(slug, req.user) : null;
      if (manifest == null) {
        return null;
      }
      return {
        title: manifest.title,
        project: manifest.project,
        url: `/artifacts/${slug}`,
        thumbnail: `/api/artifacts/items/${slug}/thumb`,
        answered: manifest.answered,
        questions: manifest.total,
      };
    },
  };
}

router.post('/resolve', requireJwtAuth, async (req, res) => {
  const { conversationId, refs } = req.body ?? {};
  const read = Array.isArray(refs)
    ? readRefs(
        Object.fromEntries(
          refs.map((ref) => [
            ref?.target,
            {
              [ref?.kind]: ref?.id,
              ...(ref?.path !== undefined && { path: ref.path }),
              ...(ref?.account !== undefined && { account: ref.account }),
            },
          ]),
        ),
      )
    : null;
  if (typeof conversationId !== 'string' || !ID.test(conversationId) || read == null) {
    return res.status(400).json({ code: 'BAD_REQUEST' });
  }
  try {
    const drawing = { extra: DRIVE_EXTRA_CALLS };
    const values = await resolveSurfaceRefs(read, sourcesFor(req, conversationId, drawing));
    return res.json({ values: offerThumbnails(drawing, read, values) });
  } catch (error) {
    logger.error(`[surfaces] could not resolve references: ${error.message}`);
    return res.status(500).json({ code: 'SURFACE_UNAVAILABLE' });
  }
});

/** A picture's bytes, as the head serves every one: its own type as the bytes say it, and nothing it could run. */
function sendPicture(res, image, maxAge) {
  res.set({
    'Content-Type': image.type,
    'Content-Length': String(image.data.length),
    'Cache-Control': `private, max-age=${maxAge}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  return res.status(200).end(image.data);
}

/**
 * A remote picture. One bound to the result of a connector that lists its host, or from a site the person keeps always shown, is
 * fetched as the page asks; any other only when the person pressed for it (`asked`), so nothing a model or a page wrote is called
 * without a person's click or standing choice.
 */
router.get('/image', requireJwtAuth, async (req, res) => {
  const { conversationId, url, call, asked } = req.query;
  const notFound = () => res.status(404).json({ code: 'NOT_FOUND' });
  if (
    typeof conversationId !== 'string' ||
    !ID.test(conversationId) ||
    typeof url !== 'string' ||
    url.length > MAX_URL_CHARS
  ) {
    return notFound();
  }
  const release = await takePlace(req.user.id);
  if (release == null) {
    res.set('Retry-After', '5');
    return res.status(429).json({ code: 'TOO_MANY' });
  }
  const askFirst = () => res.status(409).json({ code: 'ASK_FIRST' });
  try {
    let how = {};
    if (asked !== '1') {
      const hosts =
        typeof call === 'string' && call.length <= 200
          ? await loadsByItself({
              userId: req.user.id,
              conversationId,
              callId: call,
              url,
              sources: sourcesFor(req, conversationId),
              imageHosts: (server) => imageHostsOf(server, req.user.id),
            })
          : null;
      const allowed = hosts ?? (await pictureSitesOf(db.getUserById, req.user.id));
      if (!hostListed(url, allowed)) {
        return askFirst();
      }
      how = { mayFollow: (next) => hostListed(next, allowed) };
    }
    const image = await fetchSurfaceImage(url, how);
    return image == null ? notFound() : sendPicture(res, image, 3600);
  } catch (error) {
    if (error instanceof UnlistedRedirectError) {
      return askFirst();
    }
    logger.warn(`[surfaces] could not fetch a picture: ${error.message}`);
    return notFound();
  } finally {
    release();
  }
});

/**
 * A Drive file's thumbnail, read as the person through their own Google server: the bytes come back here, so the browser never goes
 * to a Google address. A file they cannot open, one with no picture and a failed read are all "not found".
 */
router.get('/drive/thumbnail', requireJwtAuth, async (req, res) => {
  const notFound = () => res.status(404).json({ code: 'NOT_FOUND' });
  const { account, file } = req.query;
  const ref = readRefs({ '/thumbnail': { drive: file, account } })?.[0];
  if (ref == null) {
    return notFound();
  }
  const release = await takePlace(req.user.id);
  if (release == null) {
    res.set('Retry-After', '5');
    return res.status(429).json({ code: 'TOO_MANY' });
  }
  try {
    const google = await googleServerOf(req, ref.account);
    const args = { file_id: ref.id };
    /** The head's own read, which no model has: it runs where the metadata's does, unless the policy refuses the tool itself. */
    if (
      google == null ||
      (await google.decide('get_drive_file_permissions', args)) !== 'allow' ||
      (await google.decide(DRIVE_THUMBNAIL_TOOL, args)) === 'deny'
    ) {
      return notFound();
    }
    const text = await google.call(DRIVE_THUMBNAIL_TOOL, args);
    const image = text == null ? null : readThumbnail(text);
    if (image == null) {
      return notFound();
    }
    /** The address says nothing of who asked: what one person was answered is not given to the next on the same browser. */
    res.vary('Authorization');
    return sendPicture(res, image, 60);
  } catch (error) {
    logger.warn(`[surfaces] could not read a thumbnail: ${error.message}`);
    return notFound();
  } finally {
    release();
  }
});

router.get('/sites', requireJwtAuth, sites.list);
router.put('/sites', requireJwtAuth, sites.add);
router.delete('/sites/:site', requireJwtAuth, sites.remove);

module.exports = router;
