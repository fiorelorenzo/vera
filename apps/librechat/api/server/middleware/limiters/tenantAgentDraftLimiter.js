/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("From one sentence").
 *
 * Each sheet prepared from a sentence is a model call the person pays for: twenty an hour a person is far above what someone
 * reading what they get would ask for, and keeps a page or a script from spending their plan.
 */
const rateLimit = require('express-rate-limit');
const { limiterCache } = require('@librechat/api');

const tenantAgentDraftLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.user.id,
  store: limiterCache('tenant_agent_draft_limiter'),
  handler: (_req, res) =>
    res.status(429).json({ error: 'too many sheets prepared this hour', code: 'draft_limit' }),
});

module.exports = tenantAgentDraftLimiter;
