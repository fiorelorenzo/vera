/**
 * TENANT-ONLY. What a surface of the card language asks the head for (docs/decisions.md, "Data goes by reference"): the values its
 * references point at, and its remote pictures, both for the signed-in person only. The rules are `@librechat/api`'s `surfaces/`;
 * this file says where the person's own data is.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { readRefs } = require('librechat-data-provider');
const {
  conversationUrls,
  fetchSurfaceImage,
  resolveSurfaceRefs,
  GenerationJobManager,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { canSee } = require('~/server/services/tenantAccess');
const { readManifest } = require('~/server/services/publishedArtifacts');
const db = require('~/models');

const router = express.Router();

const ID = /^[A-Za-z0-9_-]{1,100}$/;

/** The person's own view of one conversation: its stored messages, the running turn, the held calls, their files and artifacts. */
function sourcesFor(req, conversationId) {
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
            { [ref?.kind]: ref?.id, ...(ref?.path !== undefined && { path: ref.path }) },
          ]),
        ),
      )
    : null;
  if (typeof conversationId !== 'string' || !ID.test(conversationId) || read == null) {
    return res.status(400).json({ code: 'BAD_REQUEST' });
  }
  try {
    return res.json({
      values: await resolveSurfaceRefs(read, sourcesFor(req, conversationId)),
    });
  } catch (error) {
    logger.error(`[surfaces] could not resolve references: ${error.message}`);
    return res.status(500).json({ code: 'SURFACE_UNAVAILABLE' });
  }
});

router.get('/image', requireJwtAuth, async (req, res) => {
  const { conversationId, url } = req.query;
  const notFound = () => res.status(404).json({ code: 'NOT_FOUND' });
  if (typeof conversationId !== 'string' || !ID.test(conversationId) || typeof url !== 'string') {
    return notFound();
  }
  try {
    const known = await conversationUrls(sourcesFor(req, conversationId));
    const image = known.has(url) ? await fetchSurfaceImage(url) : null;
    if (image == null) {
      return notFound();
    }
    res.set({
      'Content-Type': image.type,
      'Content-Length': String(image.data.length),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    return res.status(200).end(image.data);
  } catch (error) {
    logger.warn(`[surfaces] could not fetch a picture: ${error.message}`);
    return notFound();
  }
});

module.exports = router;
