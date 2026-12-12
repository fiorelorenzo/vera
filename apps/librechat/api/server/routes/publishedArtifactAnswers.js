const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { isArtifactsConfigured } = require('~/server/services/publishedArtifacts');
const {
  answerArtifact,
  resendAnswers,
  localeOf,
} = require('~/server/services/publishedArtifactAnswers');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const { postNote } = require('./tenant');

/**
 * Product patch: the answers to an artifact's questions (LOR-728, docs/head/artifacts.md, "The artifacts page").
 *
 * The artifacts page's other routes (`publishedArtifacts.js`) only read, and a test pins that: this is the one writer, kept in a
 * router of its own so that stays true. It is the head's own session that answers, never the artifact (a sandboxed frame has no
 * token to send), and both routes are the signed-in person's alone: an artifact that is not theirs answers as one that does
 * not exist.
 *
 *   POST /items/:slug/answers   `{ answers: { <question id>: <value> }, locale? }` records them at the artifacts service;
 *                               the answer that completes the artifact also posts them into the conversation it was published
 *                               from. 200 with the artifact (as the page shows it) and `delivery`: `pending` (not complete yet),
 *                               `sent`, `none` (no conversation named), `gone` (that conversation is not theirs any more) or `failed`
 *   POST /items/:slug/postback  `{ locale? }` another go at that post, for an artifact that is complete and not yet sent
 */
const router = express.Router();

/**
 * On each route, never `router.use`: a path this router does not own must fall through to the page's other routes and the
 * app's 404, with a session or without one.
 */
const guard = [
  requireJwtAuth,
  requireSection('artifacts'),
  (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isArtifactsConfigured()) {
      return res.status(404).json({ code: 'ARTIFACTS_NOT_CONFIGURED' });
    }
    return next();
  },
];

const json = express.json({ limit: '16kb' });

router.post('/items/:slug/answers', ...guard, json, async (req, res) => {
  const answers = req.body?.answers;
  if (answers == null || typeof answers !== 'object' || Array.isArray(answers)) {
    return res.status(400).json({ code: 'INVALID_ANSWERS' });
  }
  try {
    const { status, body } = await answerArtifact(req.params.slug, answers, req.user, {
      locale: localeOf(req.body?.locale),
      post: postNote,
    });
    return res.status(status).json(body);
  } catch (error) {
    logger.error(
      `[artifacts] could not record the answers of ${req.params.slug}: ${error.message}`,
    );
    return res.status(500).json({ code: 'ARTIFACTS_UNAVAILABLE' });
  }
});

router.post('/items/:slug/postback', ...guard, json, async (req, res) => {
  try {
    const { status, body } = await resendAnswers(req.params.slug, req.user, {
      locale: localeOf(req.body?.locale),
      post: postNote,
    });
    return res.status(status).json(body);
  } catch (error) {
    logger.error(`[artifacts] could not post the answers of ${req.params.slug}: ${error.message}`);
    return res.status(500).json({ code: 'ARTIFACTS_UNAVAILABLE' });
  }
});

module.exports = router;
