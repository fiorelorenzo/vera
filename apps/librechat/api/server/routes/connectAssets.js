const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md ("Machines: the client", LOR-923).
 *
 * The two files a person's machine downloads to connect, from the head's own image (`/app/connect`, staged from `packages/connect` by
 * `deploy/overlay/stage.mjs`; `TENANT_CONNECT_DIR` in a spec), so a machine gets the client of the installation's own version. No session: the script is public text, a ticket is what connects a machine.
 *
 *   GET /connect.sh           the POSIX installer, with this installation's origin written into it
 *   GET /connect/vera.mjs     the client itself, as it is
 *
 * `no-store`: a machine must never be handed a stale client from a cache after an update. The client carries a strong `ETag` (the quoted sha256
 * of the text it is served as) so a machine that keeps itself at this version (`vera sync`) asks conditionally and is told 304 when nothing changed.
 */
const router = express.Router();

const DEFAULT_DIR = '/app/connect';
const ORIGIN_PLACEHOLDER = '@ORIGIN@';
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/;

const dirOf = () => (process.env.TENANT_CONNECT_DIR ?? '').trim() || DEFAULT_DIR;

/** The address a machine reaches the head on: the install's own (`DOMAIN_CLIENT`), else the one this request came in on. Null when neither is a plain origin. */
function originOf(req) {
  const configured = (process.env.DOMAIN_CLIENT ?? '').trim().replace(/\/+$/, '');
  const candidate = configured || `${req.protocol}://${req.get('host') ?? ''}`;
  try {
    const url = new URL(candidate);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !HOST.test(url.host)) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function sendFile(req, res, name, type, transform = (text) => text, { strongEtag = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(path.join(dirOf(), name), 'utf8');
  } catch {
    return res.status(404).type('text/plain').send('Not found\n');
  }
  const body = transform(text);
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': `${type}; charset=utf-8`,
  });
  if (strongEtag) {
    const etag = `"${crypto.createHash('sha256').update(body).digest('hex')}"`;
    res.set('ETag', etag);
    if (req.get('If-None-Match') === etag) {
      return res.status(304).end();
    }
  }
  return res.send(body);
}

router.get('/connect.sh', (req, res) => {
  const origin = originOf(req);
  if (origin === null) {
    return res
      .status(400)
      .type('text/plain')
      .send('This address cannot be used to connect a machine.\n');
  }
  return sendFile(req, res, 'connect.sh', 'text/x-shellscript', (text) =>
    text.split(ORIGIN_PLACEHOLDER).join(origin),
  );
});

router.get('/connect/vera.mjs', (req, res) =>
  sendFile(req, res, 'vera.mjs', 'text/javascript', undefined, { strongEtag: true }),
);

module.exports = router;
