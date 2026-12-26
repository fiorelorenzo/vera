/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A route that calls a host service for the signed-in person must be able to sign who they are. Behind `requireJwtAuth`,
 * this answers 401 when the session cannot be signed for `aud` (no `VERA_IDENTITY_KEY`, no usable id or email)
 * instead of letting the call go out unidentified.
 */
const { identityHeaders } = require('~/server/services/tenantIdentity');

/** @param {string} aud the host service's audience */
function requireIdentity(aud) {
  return (req, res, next) => {
    if (Object.keys(identityHeaders(req.user, { aud })).length === 0) {
      return res.status(401).json({ error: 'no signed identity for this session' });
    }
    return next();
  };
}

module.exports = { requireIdentity };
