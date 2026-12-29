const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { PrincipalType } = require('librechat-data-provider');
const db = require('~/models');
const { listArtifacts, isArtifactsConfigured } = require('~/server/services/publishedArtifacts');
const {
  getShare,
  shareArtifact,
  setPublicLink,
  closeArtifact,
  searchPeople,
} = require('~/server/services/publishedArtifactShare');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection, canSee } = require('~/server/services/tenantAccess');

/**
 * Product patch: who an artifact is shared with (docs/develop/head/artifacts.md, "The artifacts page").
 *
 * Another router of its own, like the answers' (the page's read router stays `GET` only and its spec says so). Session-bound, and
 * the owner's alone: an artifact that is not theirs is "not found", one that is only shared with them a 403.
 *
 *   GET  /items/:slug/share        `{ everyone, people: [{ id, name, email }] }`, who it is shared with now
 *   POST /items/:slug/share        `{ everyone?: boolean, users?: string[] }` replaces the share at the artifacts service as the signed-in
 *                                  person; answers the new share as `GET` does
 *   POST /items/:slug/public       `{ enabled: boolean }` turns the public view-only link on or off; answers `{ publicPath }`, null while off
 *   GET  /public-links             the caller's own artifacts that have a public link, open or past its end; needs no section
 *   DELETE /items/:slug/public     turns the owner's public link off; needs no section
 *   POST /items/:slug/close        deletes the artifact for good as the signed-in person, the owner's alone; answers `{ closed: true }`
 *   GET  /items/:slug/people?q=    the people of this installation to pick from (at most ten)
 */
const router = express.Router();

const configured = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!isArtifactsConfigured()) {
    return res.status(404).json({ code: 'ARTIFACTS_NOT_CONFIGURED' });
  }
  return next();
};
const guard = [requireJwtAuth, requireSection('artifacts'), configured];
/** What an owner may always do, whatever sections their role has: see their public links and close them. */
const own = [requireJwtAuth, configured];

const json = express.json({ limit: '8kb' });
const deps = {
  findUsers: (...args) => db.findUsers(...args),
  findTeam: (...args) => db.findTeam(...args),
  searchPrincipals: (...args) => db.searchPrincipals(...args),
  canSee,
  userType: PrincipalType.USER,
  claimGuests: (args) =>
    require('~/server/services/tenantGuests').defaultGuests().claimForShare(args),
};

const answer = (res, { status, body }) => res.status(status).json(body);
const unavailable = (res, slug, error) => {
  logger.error(`[artifacts] could not reach the share of ${slug}: ${error.message}`);
  return res.status(500).json({ code: 'ARTIFACTS_UNAVAILABLE' });
};

router.get('/items/:slug/share', ...guard, async (req, res) => {
  try {
    return answer(res, await getShare(req.params.slug, req.user, deps));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

router.post('/items/:slug/share', ...guard, json, async (req, res) => {
  try {
    return answer(res, await shareArtifact(req.params.slug, req.body, req.user, deps));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

router.post('/items/:slug/public', ...guard, json, async (req, res) => {
  try {
    return answer(res, await setPublicLink(req.params.slug, req.body, req.user));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

router.get('/public-links', ...own, async (req, res) => {
  try {
    const { items } = await listArtifacts(req.user);
    return res.json({
      items: items.filter(
        (item) => item.role === 'owner' && (item.public || item.publicExpiresAt != null),
      ),
    });
  } catch (error) {
    return unavailable(res, 'the public links', error);
  }
});

router.delete('/items/:slug/public', ...own, async (req, res) => {
  try {
    return answer(res, await setPublicLink(req.params.slug, { enabled: false }, req.user));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

router.post('/items/:slug/close', ...guard, async (req, res) => {
  try {
    return answer(res, await closeArtifact(req.params.slug, req.user));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

router.get('/items/:slug/people', ...guard, async (req, res) => {
  try {
    return answer(res, await searchPeople(req.params.slug, req.query.q, req.user, deps));
  } catch (error) {
    return unavailable(res, req.params.slug, error);
  }
});

module.exports = router;
