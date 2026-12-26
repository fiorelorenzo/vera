const express = require('express');
const { readFrame } = require('~/server/services/browserFrames');
const { requireJwtAuth } = require('~/server/middleware');

/**
 * Product patch: serves the picture a browser tool call left (docs/develop/head/browser.md, "The browser card").
 *
 * One route, `GET /:id`, for a signed-in session. Nothing but `GET` is registered, so a write verb falls through
 * to the app's 404. The id is the only input and it is checked against a fixed shape before it touches the file
 * system; every refusal, whatever the reason (a bad id, no such frame, an expired one, a file that is not what the
 * shim writes), is the same bare 404, so the route says nothing about which frames exist.
 */
const router = express.Router();

router.get('/:id', requireJwtAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const frame = await readFrame(req.params.id);
  if (frame == null) {
    return res.status(404).json({ code: 'FRAME_NOT_FOUND' });
  }
  res.set({
    'Content-Type': frame.contentType,
    'Content-Length': String(frame.buffer.length),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    /** When the copy goes, so the card states the real lifetime and not one it assumed. */
    'X-Frame-Expires-At': String(frame.expiresAt),
  });
  return res.status(200).end(frame.buffer);
});

module.exports = router;
