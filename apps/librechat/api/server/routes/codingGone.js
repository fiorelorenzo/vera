/**
 * TENANT-ONLY. Vera no longer does coding work (docs/decisions.md), so the routes that served it answer 404 as if they did not exist:
 * the run panel (`/api/tenant/runs`), the GitHub connection (`/api/tenant/github`), the approval ledger (`/api/approvals`) and the
 * approval settings proxy (`/api/tenant/approvals`, whose router is gone). The routers of the run panel and of the GitHub connection stay in the tree, unmounted, until the cards that delete them land.
 */
const GONE_PREFIXES = [
  '/api/approvals',
  '/api/tenant/runs',
  '/api/tenant/github',
  '/api/tenant/approvals',
];

function codingGone(req, res) {
  res.status(404).json({ message: 'Not found' });
}

/** Mounts the 404 on every prefix of the retired coding surface. */
function mountCodingGone(app) {
  for (const prefix of GONE_PREFIXES) {
    app.use(prefix, codingGone);
  }
}

module.exports = { GONE_PREFIXES, codingGone, mountCodingGone };
