/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/settings.md ("Invite and reset links").
 *
 * The two public calls behind an invite or reset link (look at it, use it) take a token nobody can guess, so this is not what
 * keeps them safe; it keeps a page left open on a phone, or a script, from hammering them. Thirty calls per address in ten minutes
 * is far above what a person typing a password twice needs.
 */
const rateLimit = require('express-rate-limit');
const { limiterCache, removePorts } = require('@librechat/api');

const windowMs = 10 * 60 * 1000;
const max = 30;

const tenantInviteLimiter = rateLimit({
  windowMs,
  max,
  keyGenerator: removePorts,
  store: limiterCache('tenant_invite_limiter'),
  handler: (_req, res) =>
    res.status(429).json({
      code: 'rate_limited',
      message: `Too many attempts, please try again after ${windowMs / 60000} minutes.`,
    }),
});

module.exports = tenantInviteLimiter;
