/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The in-process fan-out behind `GET /api/tenant/inbox/stream` (`routes/tenant.js`: a message the host posted,
 * event `message`, one only to toast, event `notice`, and a conversation about to answer by itself, event `resume`).
 *
 * One replica, one process: a queue here would be ceremony.
 */
const { EventEmitter } = require('node:events');

const bus = new EventEmitter();
bus.setMaxListeners(0);

module.exports = { bus };
