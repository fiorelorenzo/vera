/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/sign-in.md ("From Settings").
 *
 * The callback of a sign-in test is public and comes before the login limiter, and each one is relayed to the Settings service with its key. A test has a state
 * nobody can guess, so this is not what keeps it safe; it keeps a script from hammering the service through the head. Thirty answers per address in ten minutes
 * is far above what an owner testing a client needs. A callback of a real sign-in is not counted here.
 */
const rateLimit = require('express-rate-limit');
const { limiterCache, removePorts } = require('@librechat/api');
const { isSignInTest, refuseTooMany } = require('~/server/services/tenantSignInTest');

const tenantSignInTestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: removePorts,
  store: limiterCache('tenant_sign_in_test_limiter'),
  skip: (req) => !isSignInTest(req),
  handler: refuseTooMany,
});

module.exports = tenantSignInTestLimiter;
