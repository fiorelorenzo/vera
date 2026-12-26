/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The single-use tickets that open the screen WebSocket (`/api/tenant/screen/:profile/ws`). A browser cannot set a
 * header on a WebSocket, and the session token must never ride in a URL, so a signed-in page first asks for a ticket
 * (a POST under session auth) and spends it once in the socket's query string. A ticket is 32 random bytes held only
 * in this process's memory, bound to the user object that asked and to one profile, good for `TTL_MS`, gone the
 * first time it is consumed (right or wrong profile). Nothing here is reachable from a model: only a browser
 * session's route issues one.
 *
 * One replica, so a Map: a restart forgetting every ticket just makes the page ask again.
 */
const { randomBytes } = require('node:crypto');

const TTL_MS = 20_000;
/** A ticket is minted per open screen; this many outstanding at once is far beyond any honest use. */
const MAX_TICKETS = 256;

/** `ticket -> { user, profile, expiresAt }`, oldest first (Map keeps insertion order). */
const tickets = new Map();

function sweep(now) {
  for (const [ticket, entry] of tickets) {
    if (entry.expiresAt <= now) {
      tickets.delete(ticket);
    }
  }
}

/**
 * @param {object} user the verified session's user (`req.user`)
 * @param {string} profile
 * @returns {{ ticket: string, expiresInMs: number }}
 */
function issue(user, profile) {
  const now = Date.now();
  if (tickets.size >= MAX_TICKETS) {
    sweep(now);
  }
  while (tickets.size >= MAX_TICKETS) {
    tickets.delete(tickets.keys().next().value);
  }
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { user, profile, expiresAt: now + TTL_MS });
  return { ticket, expiresInMs: TTL_MS };
}

/**
 * Spends a ticket. Always removes it, so a wrong profile burns it too.
 * @param {unknown} ticket
 * @param {string} profile
 * @returns {object | null} the user it was issued to, or null (unknown, spent, expired or another profile's)
 */
function consume(ticket, profile) {
  if (typeof ticket !== 'string') {
    return null;
  }
  const entry = tickets.get(ticket);
  if (!entry) {
    return null;
  }
  tickets.delete(ticket);
  return entry.expiresAt > Date.now() && entry.profile === profile ? entry.user : null;
}

const size = () => tickets.size;
const clear = () => tickets.clear();

module.exports = { issue, consume, size, clear, TTL_MS, MAX_TICKETS };
