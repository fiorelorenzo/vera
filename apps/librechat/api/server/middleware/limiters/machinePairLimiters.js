/**
 * TENANT-ONLY. Never goes upstream: see docs/head/machines.md ("Machines: pairing and the relay", LOR-922).
 *
 * The two calls a machine makes before it has a key (ask to be connected with a ticket, poll for the answer) take no session, so each
 * is limited twice: by the address it comes from, and by the secret it carries (the ticket, the poll token), so one address cannot
 * wear a ticket down and many addresses cannot wear one ticket down. The secrets cannot be guessed (256 bits); this keeps a loop from
 * hammering the database. A poll comes every couple of seconds for up to ten minutes, which the poll limits allow for.
 */
const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { limiterCache, removePorts } = require('@librechat/api');

const windowMs = 10 * 60 * 1000;

const handler = (_req, res) =>
  res.status(429).json({
    code: 'rate_limited',
    message: `Too many attempts, please try again after ${windowMs / 60000} minutes.`,
  });

const byAddress = (name, max) =>
  rateLimit({ windowMs, max, handler, keyGenerator: removePorts, store: limiterCache(name) });

/** Limits by the hash of `body[field]`; a body with no such text is counted against the address instead. */
const bySecret = (name, max, field) =>
  rateLimit({
    windowMs,
    max,
    handler,
    keyGenerator: (req) =>
      typeof req.body?.[field] === 'string'
        ? crypto.createHash('sha256').update(req.body[field]).digest('hex')
        : removePorts(req),
    store: limiterCache(name),
  });

module.exports = {
  pairAddressLimiter: byAddress('machine_pair_address_limiter', 20),
  pairTicketLimiter: bySecret('machine_pair_ticket_limiter', 5, 'ticket'),
  pollAddressLimiter: byAddress('machine_poll_address_limiter', 600),
  pollTokenLimiter: bySecret('machine_poll_token_limiter', 400, 'pollToken'),
};
