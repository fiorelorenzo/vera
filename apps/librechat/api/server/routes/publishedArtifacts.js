const { pipeline } = require('stream/promises');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  SLUG,
  isArtifactsConfigured,
  listArtifacts,
  readManifest,
  readTitle,
  isPublicLink,
  cleanSegments,
  readThumb,
  markSeen,
  mintTicket,
  verifyTicket,
  openArtifactFile,
} = require('~/server/services/publishedArtifacts');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const { renderShell, injectReset, themeOf } = require('~/server/services/artifactFrame');

/**
 * Product patch: the artifacts page's data and the artifacts themselves (docs/head/artifacts.md, "The artifacts page").
 *
 * Only `GET` is registered, so a write verb falls through to the app's 404.
 *
 * An artifact belongs to the person it was published for (docs/multi-user.md): the list, the thumbnail and
 * the ticket are scoped to `req.user` and an artifact that is not theirs answers exactly as one that does not exist. A ticket
 * is minted only for an artifact the session owns, so `/view/<ticket>/` needs no person of its own.
 *
 *   GET /items                    the open artifacts' manifests, each with `seen` (session)
 *   GET /items/:slug/thumb        one artifact's thumbnail (session; fetched with the Bearer token, drawn from a blob)
 *   GET /items/:slug/ticket       a short-lived ticket for one artifact (session); opening an artifact is asking for
 *                                 its ticket, so an unseen one is marked seen at the artifacts service here
 *   GET /view/:ticket/            the frame (LOR-758): a small shell document with the standard sheet, whose one child is the
 *                                 artifact's page; what the head's viewer frames and what "Open in a new tab" opens
 *   GET /view/:ticket/*path       the artifact's own files, under the ticket and no session; a page (`text/html`) is sent whole
 *                                 with one rule put in that zeroes its own `html` and `body` margin
 *   GET /public/:slug/:token/     the same frame, for anyone holding the public link the owner turned on (LOR-760); `*path` as above
 *
 * The public link has no session and no ticket: the credential is a 192-bit secret the artifacts service wrote into the manifest, read
 * on every request (`isPublicLink`), so turning it off or closing the artifact ends it with the next one. It is served by the same
 * `serveArtifact` as a ticket, under the same headers, sandbox and `mayBeFramed`; it adds `X-Robots-Tag: noindex`. Nothing else of the app is under it.
 *
 * The last is the one that matters. An artifact is a page an agent wrote, and its script is not trusted: a frame
 * cannot send the session's Bearer token, so the ticket is the credential, carried in the path so the artifact's
 * relative links (`style.css`, `img/a.png`) resolve under it. Every response there carries
 * `Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms`, with no `allow-same-origin`: the
 * document gets an opaque origin, so its script cannot read this site's storage or cookies and cannot make a
 * request this site would answer as the signed-in person (a response to an opaque origin is not readable without
 * a CORS grant, and `cors()` here grants no credentials). `mayBeFramed` refuses any frame of another
 * site (the shell, the page and every file), `nosniff` keeps a file the type table does not know from being run as something else, and
 * `no-referrer` keeps the ticket out of any request the artifact makes. Every refusal is the same bare 404.
 */
/** Strict: `/view/:ticket` (no slash, redirected) and `/view/:ticket/` (served) are different routes on purpose. */
const router = express.Router({ strict: true });

const SANDBOX = 'sandbox allow-scripts allow-popups allow-forms';
const NOT_FOUND = { code: 'ARTIFACT_NOT_FOUND' };

/** The route is bound to nothing when the deployment mounted no directory, and says so. */
function requireConfigured(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!isArtifactsConfigured()) {
    return res.status(404).json({ code: 'ARTIFACTS_NOT_CONFIGURED' });
  }
  return next();
}

router.get(
  '/items',
  requireJwtAuth,
  requireSection('artifacts'),
  requireConfigured,
  async (req, res) => {
    try {
      res.json(await listArtifacts(req.user));
    } catch (error) {
      logger.error(`[artifacts] could not list the artifacts: ${error.message}`);
      res.status(500).json({ code: 'ARTIFACTS_UNAVAILABLE' });
    }
  },
);

router.get(
  '/items/:slug/thumb',
  requireJwtAuth,
  requireSection('artifacts'),
  requireConfigured,
  async (req, res) => {
    const thumb = SLUG.test(req.params.slug) ? await readThumb(req.params.slug, req.user) : null;
    if (thumb == null) {
      return res.status(404).json(NOT_FOUND);
    }
    res.set({
      'Content-Type': 'image/png',
      'Content-Length': String(thumb.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    return res.status(200).end(thumb);
  },
);

router.get(
  '/items/:slug/ticket',
  requireJwtAuth,
  requireSection('artifacts'),
  requireConfigured,
  async (req, res) => {
    const manifest = SLUG.test(req.params.slug)
      ? await readManifest(req.params.slug, req.user)
      : null;
    const minted = manifest == null ? null : mintTicket(manifest.slug);
    if (minted == null) {
      return res.status(404).json(NOT_FOUND);
    }
    /** The service's own record of "opened"; the answer says what the list will show from now on. */
    const seen = manifest.seen || (await markSeen(manifest.slug, req.user));
    return res.json({
      ...manifest,
      seen,
      path: `/api/artifacts/view/${minted.ticket}/`,
      ticketExpiresAt: minted.expiresAt,
    });
  },
);

/** An artifact's files, relative links resolve only under a trailing slash. */
router.get('/view/:ticket', requireConfigured, (req, res) => {
  const slug = verifyTicket(req.params.ticket);
  if (slug == null) {
    return res.status(404).json(NOT_FOUND);
  }
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  return res.redirect(308, `/api/artifacts/view/${req.params.ticket}/${query}`);
});

/** One byte range: `bytes=<first>-<last>`, `bytes=<first>-` or `bytes=-<suffix length>` (RFC 9110, 14.1.2). */
const BYTE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * The one byte range a request asks for, `{ start, end }` inclusive, `null` to send the whole file, or `'unsatisfiable'`.
 * Safari and iOS WebKit play audio and video only from a server that answers a range with a `206`, so a single range is
 * honoured, and one that starts past the end (or a zero-length suffix, or any range of an empty file) is a `416`.
 * Anything else is answered with the whole file, as RFC 9110 lets a server do: a header that does not parse (`5-2`
 * included), a unit other than bytes, several ranges (no multipart here), and an `If-Range`, since these responses carry
 * no validator it could match. Express's `req.range` is not used because it answers "unsatisfiable" for a header that
 * does not parse as well, which would turn a malformed request into a `416`.
 */
function requestedRange(req, size) {
  const header = req.headers.range;
  if (typeof header !== 'string' || req.headers['if-range'] != null) {
    return null;
  }
  const match = BYTE_RANGE.exec(header.trim());
  if (match == null || (match[1] === '' && match[2] === '')) {
    return null;
  }
  if (match[1] === '') {
    const suffix = Number(match[2]);
    return suffix === 0 || size === 0
      ? 'unsatisfiable'
      : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] === '' ? Infinity : Number(match[2]);
  if (last < start) {
    return null;
  }
  if (start >= size) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(last, size - 1) };
}

/**
 * The headers every response under a ticket carries, the shell and the nested page alike.
 */
const DOCUMENT_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': `${SANDBOX}; frame-ancestors 'self'`,
  'Referrer-Policy': 'no-referrer',
  /**
   * The sandbox gives the page an opaque origin, so its own images and scripts are cross-origin requests to this
   * site, and the app-wide helmet `same-origin` CORP would refuse every one (`ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`).
   * Relaxed on these responses only; the ticket in the path is still the credential and nothing here is cookie-bound.
   */
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'private, no-store',
};

/**
 * The policy of the agent's page itself, the shell's one child. The shell has an opaque origin (it is sandboxed too), and Chromium
 * matches `frame-ancestors 'self'` against an ancestor's origin, so a page that kept it would be refused inside its own shell. The
 * sandbox is what isolates a page and it is unchanged. What `frame-ancestors` would have kept, another site framing the page, is
 * `mayBeFramed`'s job.
 */
const PAGE_CSP = SANDBOX;
/** The app-wide `X-Frame-Options: SAMEORIGIN` (helmet) refuses a frame whose parent has an opaque origin, for the same reason. */

/**
 * The shell's policy. It is a real-origin document with nothing in it to run (the page is its one child, sandboxed by the
 * `sandbox` attribute of its frame), so it carries no `sandbox` of its own and no script can run in it even if its text were ever
 * not escaped: nothing is loadable but its own inline style and a frame of this origin, and only this origin may frame it.
 */
const SHELL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/** The most of a page that is read whole to have its margin rule put in; a larger one is sent as it is, in ranges. */
const HTML_REWRITE_MAX_BYTES = 16 * 1024 * 1024;

/** A whole document of ours (not a file of the artifact's): the headers above and its exact length. */
function sendDocument(
  res,
  body,
  type,
  policy = DOCUMENT_HEADERS['Content-Security-Policy'],
  extra = {},
) {
  res.set({
    ...DOCUMENT_HEADERS,
    'Content-Security-Policy': policy,
    'Content-Type': type,
    'Content-Length': String(body.length),
    ...extra,
  });
  return res.status(200).end(body);
}

/**
 * `/view/<ticket>/`: the frame every artifact is shown in (`services/artifactFrame.js`), its one child the artifact's own page
 * at `index.html`. A ticket for an artifact that has no page is the same bare 404 as a file that does not exist.
 */
async function serveShell(req, res, slug) {
  const page = await openArtifactFile(slug, []);
  if (page == null) {
    return res.status(404).json(NOT_FOUND);
  }
  await page.handle.close().catch(() => {});
  const title = await readTitle(slug);
  return sendDocument(
    res,
    Buffer.from(renderShell({ title, theme: themeOf(req.query.theme) })),
    'text/html; charset=utf-8',
    SHELL_CSP,
  );
}

/** What a browser says a request is for when it is a frame: the ones a page of another site could use to show an artifact in its own. */
const FRAMING = new Set(['iframe', 'frame', 'embed', 'object', 'fencedframe']);

/**
 * Whether what is asked for may be loaded the way the browser is loading it. Opened on its own (a tab, a download, `curl`) is always
 * fine. Loaded as a frame it must be framed by a document of this same origin: `Sec-Fetch-Dest` and `Sec-Fetch-Site` are set by
 * the browser and a page cannot write or hide them, so a page of any other site (`cross-site`, or `same-site` on another port) is
 * refused, for the shell and for the agent's page alike. This is what the shell (a real-origin document that holds no script) and
 * the head's own viewer pass, and it is why the shell is not sandboxed: a sandboxed shell would have an opaque origin and its frame
 * of the page would look like any other site's. The agent's own page, which is sandboxed, cannot frame another file of its
 * artifact for the same reason. A browser that sends no `Sec-Fetch-Dest` is not guarded.
 */
function mayBeFramed(req) {
  if (!FRAMING.has(String(req.headers['sec-fetch-dest'] ?? '').toLowerCase())) {
    return true;
  }
  return req.headers['sec-fetch-site'] === 'same-origin';
}

/** The one file of an artifact's directory a viewer never gets, by ticket or public link: the manifest, which names its owner, readers and conversation. */
const isManifest = (segments) => {
  const clean = cleanSegments(segments);
  return clean != null && clean.length === 1 && clean[0] === 'artifact.json';
};

/**
 * The artifact `slug`, shown for a request that already proved it may see it (a ticket, or the public link). The manifest is never
 * served (the viewer reads it through the head's own API). `slug` is `null` for a proof that failed: the same bare 404 as a file that does not exist.
 */
async function serveArtifact(req, res, slug, segments) {
  if (slug != null && !mayBeFramed(req)) {
    return res.status(404).json(NOT_FOUND);
  }
  if (slug != null && isManifest(segments)) {
    return res.status(404).json(NOT_FOUND);
  }
  if (slug != null && segments.length === 0) {
    return serveShell(req, res, slug);
  }
  const file = slug == null ? null : await openArtifactFile(slug, segments);
  if (file == null) {
    return res.status(404).json(NOT_FOUND);
  }
  if (file.type.startsWith('text/html') && file.size <= HTML_REWRITE_MAX_BYTES) {
    /**
     * A page: its margin rule goes in (`injectReset`), so it is a whole 200 with its own length, never a range of the file
     * on disk.
     */
    try {
      const page = await file.handle.readFile();
      res.removeHeader('X-Frame-Options');
      return sendDocument(res, injectReset(page, themeOf(req.query.theme)), file.type, PAGE_CSP);
    } catch {
      return res.status(404).json(NOT_FOUND);
    } finally {
      await file.handle.close().catch(() => {});
    }
  }
  res.set({ ...DOCUMENT_HEADERS, 'Content-Type': file.type, 'Accept-Ranges': 'bytes' });
  const range = requestedRange(req, file.size);
  if (range === 'unsatisfiable') {
    await file.handle.close().catch(() => {});
    res.set({ 'Content-Range': `bytes */${file.size}`, 'Content-Length': '0' });
    return res.status(416).end();
  }
  const start = range == null ? 0 : range.start;
  const end = range == null ? file.size - 1 : range.end;
  res.set('Content-Length', String(end - start + 1));
  if (range == null) {
    res.status(200);
  } else {
    /**
     * `no-transform` keeps the app's `compression()` off a part: it would gzip a slice of a text file and drop the
     * length, and `Content-Range` would then name bytes the body does not hold.
     */
    res.status(206).set({
      'Content-Range': `bytes ${start}-${end}/${file.size}`,
      'Cache-Control': 'private, no-store, no-transform',
    });
  }
  /**
   * `pipeline` destroys the source when the client goes away or the response fails, so an aborted download does not
   * leave the file open. `end` stops at the size the header promised: a file that grows while it is read is not
   * streamed past Content-Length. An empty file has nothing to read (and any range of it is unsatisfiable).
   */
  if (file.size === 0) {
    await file.handle.close().catch(() => {});
    return res.end();
  }
  const stream = file.handle.createReadStream({ autoClose: true, start, end });
  try {
    await pipeline(stream, res);
  } catch {
    /** An abort or a failed read: the pipeline already destroyed both ends. */
    res.destroy();
  }
  return undefined;
}

const segmentsOf = (req) => (Array.isArray(req.params.path) ? req.params.path : []);

async function serveTicket(req, res) {
  return serveArtifact(req, res, verifyTicket(req.params.ticket), segmentsOf(req));
}

/** The public link (LOR-760): `slug` when `token` is that artifact's link right now, else `null`. */
async function publicSlug(req) {
  const { slug, token } = req.params;
  return SLUG.test(slug) && (await isPublicLink(slug, token)) ? slug : null;
}

/** The head's public page for a public link that no longer opens (LOR-879); `client/src/routes/index.tsx` holds the route. */
const UNAVAILABLE_PAGE = '/artifact-unavailable';

/** A person following a link in a tab: the browser's own navigation of a top-level document, never a frame, a fetch or a file. */
const isTabNavigation = (req) =>
  req.get('sec-fetch-dest') === 'document' && req.get('sec-fetch-mode') === 'navigate';

/**
 * A public link that does not open: turned off, deleted, expired, or never right, and the answer does not say which. A person who
 * followed it in a tab lands on the head's courtesy page; anything else (a frame, a script, a file under the link) gets the bare 404.
 */
function refusePublic(req, res) {
  if (isTabNavigation(req)) {
    return res.redirect(303, UNAVAILABLE_PAGE);
  }
  return res.status(404).json(NOT_FOUND);
}

async function servePublic(req, res) {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  const slug = await publicSlug(req);
  const segments = segmentsOf(req);
  if (slug == null && segments.length === 0) {
    return refusePublic(req, res);
  }
  return serveArtifact(req, res, slug, segments);
}

/** Relative links resolve only under a trailing slash, as for a ticket. */
router.get('/public/:slug/:token', requireConfigured, async (req, res) => {
  if ((await publicSlug(req)) == null) {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    return refusePublic(req, res);
  }
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  return res.redirect(308, `/api/artifacts/public/${req.params.slug}/${req.params.token}/${query}`);
});
router.get('/public/:slug/:token/', requireConfigured, servePublic);
router.get('/public/:slug/:token/*path', requireConfigured, servePublic);

router.get('/view/:ticket/', requireConfigured, serveTicket);
router.get('/view/:ticket/*path', requireConfigured, serveTicket);

module.exports = router;
