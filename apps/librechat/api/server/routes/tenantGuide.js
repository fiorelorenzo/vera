const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { requireJwtAuth } = require('~/server/middleware');
const { settingsAccess } = require('~/server/services/tenantAccess');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/guide-in-head.md.
 *
 * The guide a person reads inside the head: the pages of `docs/use` and `docs/administer` of the installation's own version, from
 * the head's image (`/app/guide`, staged by `deploy/overlay/stage.mjs`; `TENANT_GUIDE_DIR` in a spec or a run from a checkout).
 *
 *   GET /?lang=it     every page this person may read, in the order of each folder's index; signed in
 *   GET /img/:file    one of the pages' pictures; no session, since an <img> carries none and the pictures are the public docs'
 *
 * The pages of `administer` go only to who may read the installation's settings.
 */
const router = express.Router();

const DEFAULT_DIR = '/app/guide';
const DOORS = ['use', 'administer'];
/** The first line of a technical reference, which is no page of the guide (`src/services/skills/guide.mjs`). */
const REFERENCE_MARK = '<!-- reference: English only -->';
const PICTURE = /^[a-z0-9-]+\.(en|it)\.png$/;

const dirOf = () => (process.env.TENANT_GUIDE_DIR ?? '').trim() || DEFAULT_DIR;

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** A door's pages in `language`, in the order its index links them; a page the index lacks is not one. */
function pagesOf(door, language) {
  const folder = path.join(dirOf(), door, language === 'en' ? '' : language);
  const index = read(path.join(folder, 'README.md')) ?? '';
  const names = new Set(Array.from(index.matchAll(/\]\(([a-z0-9-]+)\.md\)/g), (m) => m[1]));
  const pages = [];
  for (const name of names) {
    const body = read(path.join(folder, `${name}.md`));
    if (body === null || body.startsWith(REFERENCE_MARK)) {
      continue;
    }
    const title = /^# (.+)$/m.exec(body)?.[1]?.trim() ?? name;
    pages.push({ id: `${door}/${name}`, door, title, body });
  }
  return pages;
}

router.get('/img/:file', (req, res) => {
  const { file } = req.params;
  if (!PICTURE.test(file)) {
    return res.status(404).end();
  }
  const found = DOORS.map((door) => path.join(door, 'img', file)).find((candidate) =>
    fs.existsSync(path.join(dirOf(), candidate)),
  );
  if (!found) {
    return res.status(404).end();
  }
  res.set({ 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
  // `root`, so a dot in a directory above the guide is not read as a hidden file.
  return res.sendFile(found, { root: path.resolve(dirOf()) });
});

router.get('/', requireJwtAuth, (req, res) => {
  const language = String(req.query.lang ?? '')
    .toLowerCase()
    .startsWith('it')
    ? 'it'
    : 'en';
  const doors = settingsAccess(req.user).read ? DOORS : ['use'];
  const pages = doors.flatMap((door) => pagesOf(door, language));
  if (pages.length === 0) {
    return res.status(404).json({ message: 'This installation carries no guide' });
  }
  res.set('Cache-Control', 'no-store');
  return res.json({ pages });
});

module.exports = router;
