/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The in-process fan-out behind `GET /api/tenant/inbox/stream`, shared by the two routes that publish
 * on it: the inbox (`routes/tenant.js`, a message the host posted: event `message`) and the runs
 * (`routes/tenantRuns.js`, the list of a person's runs changed: event `runs`, LOR-675).
 *
 * One replica, one process: a queue here would be ceremony. A `runs` event carries no run, only who
 * it is for: the client refetches its own list, which dispatch scopes to the signed identity, so a
 * stream can never carry another person's runs, and a missed event is repaired by the refetch the
 * stream's `open` already does and by the list's own interval.
 */
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

const bus = new EventEmitter();
bus.setMaxListeners(0);

/**
 * Tells every open device of `userId` that their runs changed (a run cleared on one of them), so each
 * refetches without waiting for its interval.
 *
 * @param {string} userId
 * @param {string[]} [identifiers] the runs that changed, for a client that wants to skip a refetch
 */
function announceRunsChanged(userId, identifiers = []) {
  if (!userId) {
    return;
  }
  bus.emit('runs', { id: randomUUID(), at: Date.now(), userId, runs: identifiers });
}

module.exports = { bus, announceRunsChanged };
